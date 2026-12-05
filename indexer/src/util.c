#define _POSIX_C_SOURCE 200809L
#include "indexer.h"
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>

/* Request-owned memory. A checkpoint releases each file/partition after insertion,
 * so a repository build does not keep every parsed tree or source in memory. */
struct Allocation {
    struct Allocation *next;
};
static Allocation *allocations;
jmp_buf failure;
char error_message[1024];
void fail(const char *fmt, ...) {
    va_list args;
    va_start(args, fmt);
    vsnprintf(error_message, sizeof error_message, fmt, args);
    va_end(args);
    longjmp(failure, 1);
}
void *allocate(size_t size) {
    Allocation *p;
    if (size > SIZE_MAX - sizeof *p)
        fail("Allocation overflow");
    p = malloc(sizeof *p + (size ? size : 1));
    if (!p)
        fail("Out of memory");
    p->next = allocations;
    allocations = p;
    return p + 1;
}
void *resize(void *old, size_t old_size, size_t size) {
    void *p = allocate(size);
    if (old)
        memcpy(p, old, old_size < size ? old_size : size);
    return p;
}
Allocation *memory_mark(void) { return allocations; }
void memory_reset(Allocation *mark) {
    while (allocations != mark) {
        Allocation *p = allocations;
        allocations = p->next;
        free(p);
    }
}
static void retained_free(void *p) { (void)p; }
void json_init(void) {
    cJSON_Hooks hooks = {allocate, retained_free};
    cJSON_InitHooks(&hooks);
}
char *copy_n(const char *s, size_t n) {
    char *p = allocate(n + 1);
    memcpy(p, s, n);
    p[n] = 0;
    return p;
}
char *copy(const char *s) { return copy_n(s, strlen(s)); }
char *format(const char *fmt, ...) {
    va_list args, again;
    int n;
    char *p;
    va_start(args, fmt);
    va_copy(again, args);
    n = vsnprintf(NULL, 0, fmt, args);
    va_end(args);
    if (n < 0)
        fail("Formatting failed");
    p = allocate((size_t)n + 1);
    vsnprintf(p, (size_t)n + 1, fmt, again);
    va_end(again);
    return p;
}
char *join(const char *directory, const char *name) { return format("%s/%s", directory, name); }
char *read_file(const char *path, size_t *size) {
    FILE *f = fopen(path, "rb");
    char *bytes = NULL;
    size_t used = 0, capacity = 0;
    if (!f)
        return NULL;
    for (;;) {
        size_t n;
        if (capacity - used < 65536) {
            size_t next = capacity ? capacity * 2 : 65536;
            if (next < capacity) {
                fclose(f);
                fail("File too large: %s", path);
            }
            bytes = resize(bytes, used, next + 1);
            capacity = next;
        }
        n = fread(bytes + used, 1, capacity - used, f);
        used += n;
        if (!n) {
            int bad = ferror(f);
            fclose(f);
            if (bad)
                fail("Cannot read %s", path);
            bytes[used] = 0;
            if (size)
                *size = used;
            return bytes;
        }
    }
}
void write_file(const char *path, const void *bytes, size_t size) {
    FILE *f = fopen(path, "wb");
    int saved_error = 0;
    if (!f)
        fail("Cannot create %s: %s", path, strerror(errno));
    if (fwrite(bytes, 1, size, f) != size)
        saved_error = errno ? errno : EIO;
    if (fclose(f) && !saved_error)
        saved_error = errno ? errno : EIO;
    if (saved_error)
        fail("Cannot write %s: %s", path, strerror(saved_error));
}
void make_directory(const char *path) {
    if (!*path)
        fail("Expected a nonempty directory path");
    char *p = copy(path), *part;
    struct stat st;
    for (part = p + 1;; ++part) {
        if (*part == '/' || !*part) {
            char saved = *part;
            *part = 0;
            if (mkdir(p, 0777) && errno != EEXIST)
                fail("Cannot create %s: %s", p, strerror(errno));
            if (stat(p, &st) || !S_ISDIR(st.st_mode))
                fail("Not a directory: %s", p);
            *part = saved;
            if (!saved)
                break;
        }
    }
}
uint64_t milliseconds(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t))
        fail("clock_gettime failed");
    return (uint64_t)t.tv_sec * 1000 + (uint64_t)t.tv_nsec / 1000000;
}
Json *object(void) { return cJSON_CreateObject(); }
Json *array(void) { return cJSON_CreateArray(); }
Json *get(const Json *v, const char *k) { return cJSON_GetObjectItemCaseSensitive(v, k); }
const char *string(const Json *v, const char *k) {
    Json *p = get(v, k);
    return cJSON_IsString(p) ? p->valuestring : "";
}
const char *required_string(const Json *v, const char *k) {
    Json *p = get(v, k);
    if (!cJSON_IsString(p))
        fail("Expected string: %s", k);
    return p->valuestring;
}
double number(const Json *v, const char *k) { return cJSON_GetNumberValue(get(v, k)); }
int boolean(const Json *v, const char *k) { return cJSON_IsTrue(get(v, k)); }
void set(Json *v, const char *k, Json *p) {
    if (get(v, k))
        cJSON_ReplaceItemInObjectCaseSensitive(v, k, p);
    else
        cJSON_AddItemToObject(v, k, p);
}
void str(Json *v, const char *k, const char *s) { set(v, k, cJSON_CreateString(s)); }
void num(Json *v, const char *k, double n) { set(v, k, cJSON_CreateNumber(n)); }
void add(Json *v, Json *p) { cJSON_AddItemToArray(v, p); }
Json *clone(const Json *v) { return cJSON_Duplicate(v, 1); }
Json *parse_json(const char *text) {
    const char *end;
    const char *scan = text;
    Json *v;
    /* cJSON stores C strings, so an embedded NUL must never truncate a path or
     * source silently. Escaped backslashes are skipped as a pair. */
    while (*scan) {
        if (*scan++ == '\\' && *scan) {
            if (!strncmp(scan, "u0000", 5))
                fail("JSON strings cannot contain NUL bytes");
            ++scan;
        }
    }
    v = cJSON_ParseWithOpts(text, &end, 1);
    if (!v)
        fail("Invalid JSON");
    return v;
}
char *json_text(const Json *v) {
    char *s = cJSON_PrintUnformatted(v);
    if (!s)
        fail("Cannot serialize JSON");
    return s;
}
void sort_json(Json *v, int (*compare)(const void *, const void *)) {
    size_t n = (size_t)cJSON_GetArraySize(v), i = 0;
    Json **values = allocate(n * sizeof *values), *item;
    cJSON_ArrayForEach(item, v) values[i++] = item;
    qsort(values, n, sizeof *values, compare);
    v->child = n ? values[0] : NULL;
    for (i = 0; i < n; ++i) {
        values[i]->prev = i ? values[i - 1] : values[n - 1];
        values[i]->next = i + 1 < n ? values[i + 1] : NULL;
    }
}
char *digest(const void *bytes, size_t size) {
    char *result = allocate(65);
    sha256(bytes, size, result);
    return result;
}
char *identity(const char *a, const char *b, const char *c) {
    size_t na = strlen(a), nb = strlen(b), nc = strlen(c), size = na + nb + nc + 2;
    char *bytes = allocate(size);
    memcpy(bytes, a, na + 1);
    memcpy(bytes + na + 1, b, nb + 1);
    memcpy(bytes + na + nb + 2, c, nc);
    return digest(bytes, size);
}
char *bucket(const char *key) { return copy_n(digest(key, strlen(key)), 2); }
