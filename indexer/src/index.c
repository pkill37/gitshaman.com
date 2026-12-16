#define _POSIX_C_SOURCE 200809L
#include "indexer.h"
#include "sqlite3.h"
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static sqlite3 *database;
static FILE *spool;
static int source_root = -1;
void build_cleanup(void) {
    if (database) {
        sqlite3_stmt *s;
        while ((s = sqlite3_next_stmt(database, NULL)) != NULL)
            sqlite3_finalize(s);
        sqlite3_close(database);
        database = NULL;
    }
    if (spool) {
        fclose(spool);
        spool = NULL;
    }
    if (source_root >= 0) {
        close(source_root);
        source_root = -1;
    }
    parser_cleanup();
}
static void sql(const char *text) {
    if (sqlite3_exec(database, text, NULL, NULL, NULL) != SQLITE_OK)
        fail("SQLite: %s", sqlite3_errmsg(database));
}
static sqlite3_stmt *prepare(const char *text) {
    sqlite3_stmt *s;
    if (sqlite3_prepare_v2(database, text, -1, &s, NULL) != SQLITE_OK)
        fail("SQLite: %s", sqlite3_errmsg(database));
    return s;
}
static void bind_text(sqlite3_stmt *s, int at, const char *text) {
    int rc = text ? sqlite3_bind_text(s, at, text, -1, SQLITE_TRANSIENT) : sqlite3_bind_null(s, at);
    if (rc != SQLITE_OK)
        fail("SQLite bind: %s", sqlite3_errmsg(database));
}
static void bind_number(sqlite3_stmt *s, int at, sqlite3_int64 n) {
    if (sqlite3_bind_int64(s, at, n) != SQLITE_OK)
        fail("SQLite bind: %s", sqlite3_errmsg(database));
}
static int step(sqlite3_stmt *s) {
    int rc = sqlite3_step(s);
    if (rc != SQLITE_ROW && rc != SQLITE_DONE)
        fail("SQLite: %s", sqlite3_errmsg(database));
    return rc == SQLITE_ROW;
}
static void done(sqlite3_stmt *s) {
    if (step(s))
        fail("Unexpected SQLite row");
    sqlite3_finalize(s);
}
static const char *column(sqlite3_stmt *s, int at) {
    return (const char *)sqlite3_column_text(s, at);
}
static sqlite3_int64 scalar(const char *text) {
    sqlite3_stmt *s = prepare(text);
    sqlite3_int64 result;
    if (!step(s))
        fail("Missing SQLite scalar");
    result = sqlite3_column_int64(s, 0);
    sqlite3_finalize(s);
    return result;
}
typedef struct {
    char hash[65];
    size_t size;
} Block;
static Block block(const char *output, const void *bytes, size_t size) {
    Block b;
    const char *path;
    size_t old_size;
    char *old;
    b.size = size;
    sha256(bytes, size, b.hash);
    path = join(join(output, "blocks"), b.hash);
    /* Repair existing corrupt content rather than trusting its filename. */
    old = read_file(path, &old_size);
    if (!old || old_size != size || memcmp(old, bytes, size))
        write_file(path, bytes, size);
    return b;
}
static Json *block_json(Block b) {
    Json *v = object();
    str(v, "hash", b.hash);
    num(v, "size", (double)b.size);
    return v;
}
static Block json_block(const char *output, Json *value) {
    char *bytes = json_text(value);
    return block(output, bytes, strlen(bytes));
}
static int string_compare(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}
static void insert_record(Json *record, const char *output, sqlite3_int64 offset,
                          sqlite3_int64 bytes, int selected, size_t *total_length) {
    const char *path = string(record, "path");
    sqlite3_stmt *s = prepare("INSERT INTO Files VALUES(?,?,?,?,?)");
    sqlite3_stmt *term_stmt = NULL, *doc_stmt = NULL, *call_stmt = NULL,
                 *import_stmt = NULL, *binding_stmt = NULL;
    Json *doc, *call, *import, *binding;
    bind_text(s, 1, path);
    bind_text(s, 2, string(record, "hash"));
    bind_text(s, 3, string(record, "language"));
    if (selected) {
        bind_number(s, 4, offset);
        bind_number(s, 5, bytes);
    }
    done(s);
    cJSON_ArrayForEach(doc, get(record, "documents")) {
        const char *content = string(doc, "content"), *id = string(doc, "id");
        Json *words = terms(format("%s %s %s %s", string(doc, "name"), string(doc, "signature"),
                                   string(doc, "path"), content)),
             *word;
        size_t count = (size_t)cJSON_GetArraySize(words), i = 0, j;
        char **sorted = allocate(count * sizeof *sorted);
        cJSON_ArrayForEach(word, words) sorted[i++] = word->valuestring;
        qsort(sorted, count, sizeof *sorted, string_compare);
        if (!term_stmt)
            term_stmt = prepare("INSERT INTO Terms VALUES(?,?,?,?)");
        s = term_stmt;
        sqlite3_reset(s);
        sqlite3_clear_bindings(s);
        for (i = 0; i < count; i = j) {
            for (j = i + 1; j < count && !strcmp(sorted[i], sorted[j]); ++j) {
            }
            sqlite3_reset(s);
            sqlite3_clear_bindings(s);
            bind_text(s, 1, bucket(sorted[i]));
            bind_text(s, 2, sorted[i]);
            bind_text(s, 3, id);
            bind_number(s, 4, (sqlite3_int64)(j - i));
            if (step(s))
                fail("Unexpected term row");
        }
        block(output, content, strlen(content));
        cJSON_DeleteItemFromObjectCaseSensitive(doc, "content");
        *total_length += (size_t)number(doc, "length");
        if (!doc_stmt)
            doc_stmt = prepare("INSERT OR IGNORE INTO Documents VALUES(?,?,?,?,?,?,?)");
        s = doc_stmt;
        sqlite3_reset(s);
        sqlite3_clear_bindings(s);
        bind_text(s, 1, id);
        bind_text(s, 2, path);
        bind_text(s, 3, string(doc, "name"));
        bind_text(s, 4, string(doc, "kind"));
        bind_text(s, 5, cJSON_IsString(get(doc, "parentId")) ? string(doc, "parentId") : NULL);
        bind_text(s, 6, bucket(id));
        bind_text(s, 7, json_text(doc));
        if (step(s))
            fail("Unexpected insert row");
    }
    cJSON_ArrayForEach(call, get(record, "calls")) {
        if (!call_stmt)
            call_stmt = prepare("INSERT INTO Calls VALUES(?,NULL,?,?,?,NULL,?)");
        s = call_stmt;
        sqlite3_reset(s);
        sqlite3_clear_bindings(s);
        bind_text(s, 1, string(call, "source"));
        bind_text(s, 2, path);
        bind_number(s, 3, (sqlite3_int64)number(call, "byte"));
        bind_text(s, 4, bucket(string(call, "source")));
        bind_text(s, 5, json_text(call));
        if (step(s))
            fail("Unexpected insert row");
    }
    cJSON_ArrayForEach(import, get(record, "imports")) {
        if (!import_stmt)
            import_stmt = prepare("INSERT INTO Imports VALUES(?,?)");
        s = import_stmt;
        sqlite3_reset(s);
        sqlite3_clear_bindings(s);
        bind_text(s, 1, path);
        bind_text(s, 2, json_text(import));
        if (step(s))
            fail("Unexpected insert row");
    }
    cJSON_ArrayForEach(binding, get(record, "bindings")) {
        if (!binding_stmt)
            binding_stmt = prepare("INSERT INTO Bindings VALUES(?,?,?,?,?)");
        s = binding_stmt;
        sqlite3_reset(s);
        sqlite3_clear_bindings(s);
        bind_text(s, 1, path);
        bind_text(s, 2, string(binding, "name"));
        bind_text(s, 3, string(binding, "scope"));
        bind_number(s, 4, (sqlite3_int64)number(binding, "byte"));
        bind_number(s, 5, (sqlite3_int64)number(binding, "end"));
        if (step(s))
            fail("Unexpected insert row");
    }
    sqlite3_finalize(term_stmt);
    sqlite3_finalize(doc_stmt);
    sqlite3_finalize(call_stmt);
    sqlite3_finalize(import_stmt);
    sqlite3_finalize(binding_stmt);
}
/* A cache is an optimization, never the source of the current file hash. Reject
 * malformed records rather than silently accepting missing arrays/metadata. */
static int has_fields(Json *v, const char *strings, const char *numbers) {
    char *fields = copy(strings), *p = fields, *end;
    while (*p) {
        end = strchr(p, '|');
        if (end)
            *end = 0;
        if (!cJSON_IsString(get(v, p)))
            return 0;
        if (!end)
            break;
        p = end + 1;
    }
    fields = copy(numbers);
    p = fields;
    while (*p) {
        end = strchr(p, '|');
        if (end)
            *end = 0;
        if (!cJSON_IsNumber(get(v, p)) || !isfinite(number(v, p)) || number(v, p) < 0 ||
            number(v, p) > UINT32_MAX)
            return 0;
        if (!end)
            break;
        p = end + 1;
    }
    return 1;
}
static int valid_cache(Json *record, const char *path, const char *hash) {
    Json *v;
    if (!cJSON_IsObject(record) || strcmp(string(record, "path"), path) ||
        strcmp(string(record, "hash"), hash))
        return 0;
    if (!has_fields(record, "path|hash|language", "") || !cJSON_IsArray(get(record, "documents")) ||
        !cJSON_IsArray(get(record, "calls")) || !cJSON_IsArray(get(record, "imports")) ||
        !cJSON_IsArray(get(record, "bindings")) || !cJSON_IsArray(get(record, "diagnostics")))
        return 0;
    cJSON_ArrayForEach(v, get(record, "documents")) {
        if (!has_fields(v, "id|path|name|qualifiedName|scope|kind|language|signature|contentHash",
                        "startLine|endLine|startByte|endByte|length") ||
            (!cJSON_IsNull(get(v, "parentId")) && !cJSON_IsString(get(v, "parentId"))) ||
            !cJSON_IsBool(get(v, "exported")))
            return 0;
        if (strlen(string(v, "id")) != 64 || number(v, "startByte") < 0 ||
            number(v, "endByte") < number(v, "startByte"))
            return 0;
        if (number(v, "endByte") > number(v, "startByte") && !cJSON_IsString(get(v, "content")))
            return 0;
        if ((size_t)(number(v, "endByte") - number(v, "startByte")) != strlen(string(v, "content")))
            return 0;
        if (strcmp(string(v, "contentHash"),
                   digest(string(v, "content"), strlen(string(v, "content")))))
            return 0;
    }
    cJSON_ArrayForEach(
        v, get(record, "calls")) if (!has_fields(v, "source|path|name|expression|scope|evidence",
                                                 "line|byte") ||
                                     !cJSON_IsArray(get(v, "candidates"))) return 0;
    cJSON_ArrayForEach(
        v, get(record, "imports")) if (!has_fields(v, "module|name|alias", "")) return 0;
    cJSON_ArrayForEach(
        v, get(record, "bindings")) if (!has_fields(v, "name|scope", "byte|end")) return 0;
    return 1;
}
static Json *read_cache(const char *path) {
    char *bytes = read_file(path, NULL);
    return bytes ? cJSON_ParseWithOpts(bytes, NULL, 1) : NULL;
}
static char *normalize(const char *path) {
    char *input = copy(path), *part = input, *slash, *result = allocate(strlen(path) + 1);
    size_t used = 0;
    result[0] = 0;
    if (*path == '/')
        return NULL;
    for (;;) {
        slash = strchr(part, '/');
        if (slash)
            *slash = 0;
        if (!strcmp(part, "..")) {
            if (!used)
                return NULL;
            while (used && result[used - 1] != '/')
                --used;
            if (used)
                --used;
        } else if (*part && strcmp(part, ".")) {
            size_t n = strlen(part);
            if (used)
                result[used++] = '/';
            memcpy(result + used, part, n);
            used += n;
        }
        result[used] = 0;
        if (!slash)
            break;
        part = slash + 1;
    }
    return result;
}
static Json *imported_paths(const char *path, const char *language, const char *module) {
    static const char *exts[] = {"ts", "tsx", "js", "jsx", "rs", "py", "h", "hpp"};
    static const char *suffixes[] = {"index.ts", "index.tsx", "index.js", "mod.rs", "__init__.py"};
    const char *slash = strrchr(path, '/');
    char *parent = slash ? copy_n(path, (size_t)(slash - path)) : copy(""), *base = NULL;
    Json *paths = array();
    size_t i;
    if (!strcmp(language, "rust")) {
        const char *last = NULL, *p = module, *root = strstr(path, "src/");
        char *middle, *relative;
        while ((p = strstr(p, "::"))) {
            last = p;
            p += 2;
        }
        if (!last)
            return paths;
        if (!strncmp(module, "crate::", 7)) {
            parent = root ? copy_n(path, (size_t)(root - path) + 4) : copy("");
            p = module + 7;
        } else if (!strncmp(module, "self::", 6))
            p = module + 6;
        else
            return paths;
        middle = last >= p ? copy_n(p, (size_t)(last - p)) : copy("");
        relative = allocate(strlen(middle) + 1);
        {
            char *out = relative;
            while (*middle) {
                if (middle[0] == ':' && middle[1] == ':') {
                    *out++ = '/';
                    middle += 2;
                } else
                    *out++ = *middle++;
            }
            *out = 0;
        }
        base = *parent ? join(parent, relative) : relative;
    } else if (*module == '.' || !strcmp(language, "c") || !strcmp(language, "cpp"))
        base = *parent ? join(parent, module) : copy(module);
    if (!base || !(base = normalize(base)))
        return paths;
    add(paths, cJSON_CreateString(base));
    for (i = 0; i < sizeof exts / sizeof *exts; ++i)
        add(paths, cJSON_CreateString(format("%s.%s", base, exts[i])));
    for (i = 0; i < sizeof suffixes / sizeof *suffixes; ++i)
        add(paths, cJSON_CreateString(join(base, suffixes[i])));
    return paths;
}
static int scoped(const char *call_scope, const char *doc_scope) {
    size_t n = strlen(doc_scope);
    return !n || !strcmp(call_scope, doc_scope) ||
           (!strncmp(call_scope, doc_scope, n) && !strncmp(call_scope + n, "::", 2));
}
static void resolve_calls(int progress) {
    /* Finish each bounded read before updating Calls, so SQLite never has an
     * active scan over the table being modified. Rowids only increase here. */
    sqlite3_stmt *calls =
        prepare("SELECT rowid,Path,Data FROM Calls WHERE rowid>? ORDER BY rowid LIMIT 256");
    sqlite3_stmt *shadows = prepare("SELECT count(*) FROM Bindings WHERE Path=? AND Name=? AND "
                                    "Byte<=? AND End>? AND (Scope=? OR ? LIKE Scope || '::%')");
    sqlite3_stmt *documents = prepare("SELECT Data FROM Documents WHERE Path=? AND Name=? AND "
                                      "Kind!='text' AND Parent IS NULL");
    sqlite3_stmt *languages = prepare("SELECT Language FROM Files WHERE Path=?");
    sqlite3_stmt *imports = prepare("SELECT Data FROM Imports WHERE Path=?");
    sqlite3_stmt *update = prepare("UPDATE Calls SET Target=?,TargetBucket=?,Data=? WHERE rowid=?");
    sqlite3_stmt *cached_imports, *cache_imports;
    typedef struct {
        sqlite3_int64 row;
        char *path, *data;
    } CallRow;
    sqlite3_int64 last_row = 0;
    int finished = 0;
    size_t count = 0, total = progress ? (size_t)scalar("SELECT count(*) FROM Calls") : 0;
    uint64_t last = milliseconds();
    sql("CREATE TEMP TABLE ImportMatches(Name TEXT PRIMARY KEY, Data TEXT)");
    cached_imports = prepare("SELECT Data FROM ImportMatches WHERE Name=?");
    cache_imports = prepare("INSERT INTO ImportMatches VALUES(?,?)");
    if (progress)
        fprintf(stderr, "[engine] Resolve call targets: 0/%zu calls\n", total);
    while (!finished) {
        Allocation *batch_mark = memory_mark(), *file_mark;
        CallRow *batch = allocate(256 * sizeof *batch);
        size_t rows = 0, index;
        const char *current_path = NULL;
        Json *file_imports = NULL;
        sqlite3_reset(calls);
        sqlite3_clear_bindings(calls);
        bind_number(calls, 1, last_row);
        while (step(calls)) {
            batch[rows].row = sqlite3_column_int64(calls, 0);
            batch[rows].path = copy(column(calls, 1));
            batch[rows].data = copy(column(calls, 2));
            last_row = batch[rows++].row;
        }
        sqlite3_reset(calls);
        finished = rows < 256;
        file_mark = memory_mark();
        for (index = 0; index < rows; ++index) {
            Allocation *mark;
            sqlite3_int64 row = batch[index].row, shadow;
            Json *call, *matches, *candidates, *doc;
            if (!current_path || strcmp(current_path, batch[index].path)) {
                const char *language;
                memory_reset(file_mark);
                sql("DELETE FROM ImportMatches");
                current_path = copy(batch[index].path);
                file_imports = array();
                sqlite3_reset(languages);
                sqlite3_clear_bindings(languages);
                bind_text(languages, 1, current_path);
                if (!step(languages))
                    fail("Missing source language");
                language = copy(column(languages, 0));
                sqlite3_reset(languages);
                sqlite3_reset(imports);
                sqlite3_clear_bindings(imports);
                bind_text(imports, 1, current_path);
                while (step(imports)) {
                    Json *v = parse_json(column(imports, 0));
                    set(v, "paths", imported_paths(current_path, language, string(v, "module")));
                    add(file_imports, v);
                }
                sqlite3_reset(imports);
            }
            mark = memory_mark();
            call = parse_json(batch[index].data);
            matches = array();
            candidates = array();
            const char *path = string(call, "path"), *name = string(call, "name"),
                       *expression = string(call, "expression"), *scope = string(call, "scope");
            size_t expression_length = strlen(expression), name_length = strlen(name), deepest = 0;
            char *receiver = NULL;
            int direct = !strcmp(expression, name),
                explicit = strstr(expression, "::") && !strpbrk(expression, "([<");
            int self;
            sqlite3_stmt *s = shadows;
            sqlite3_reset(s);
            sqlite3_clear_bindings(s);
            bind_text(s, 1, path);
            bind_text(s, 2, name);
            bind_number(s, 3, (sqlite3_int64)number(call, "byte"));
            bind_number(s, 4, (sqlite3_int64)number(call, "byte"));
            bind_text(s, 5, scope);
            bind_text(s, 6, scope);
            if (!step(s))
                fail("Missing shadow count");
            shadow = sqlite3_column_int64(s, 0);
            sqlite3_reset(s);
            if (expression_length > name_length &&
                !strcmp(expression + expression_length - name_length, name)) {
                size_t prefix = expression_length - name_length;
                if (expression[prefix - 1] == '.')
                    receiver = copy_n(expression, prefix - 1);
                else if (prefix >= 2 && !memcmp(expression + prefix - 2, "->", 2))
                    receiver = copy_n(expression, prefix - 2);
            }
            self = receiver && (!strcmp(receiver, "self") || !strcmp(receiver, "this"));
            if (!shadow && (direct || explicit || self)) {
                s = documents;
                sqlite3_reset(s);
                sqlite3_clear_bindings(s);
                bind_text(s, 1, path);
                bind_text(s, 2, name);
                while (step(s)) {
                    Json *v = parse_json(column(s, 0));
                    const char *ds = string(v, "scope");
                    size_t depth = strlen(ds);
                    if ((direct && scoped(scope, ds)) ||
                        (explicit && !strcmp(string(v, "qualifiedName"), expression)) ||
                        (self && *ds && scoped(scope, ds))) {
                        if (depth > deepest) {
                            matches = array();
                            deepest = depth;
                        }
                        if (depth == deepest)
                            add(matches, v);
                    }
                }
                sqlite3_reset(s);
                if (!cJSON_GetArraySize(matches) && direct) {
                    Json *v;
                    int cached = 0;
                    if (cJSON_GetArraySize(file_imports)) {
                        sqlite3_reset(cached_imports);
                        sqlite3_clear_bindings(cached_imports);
                        bind_text(cached_imports, 1, name);
                        if (step(cached_imports)) {
                            matches = parse_json(column(cached_imports, 0));
                            cached = 1;
                        }
                        sqlite3_reset(cached_imports);
                    }
                    if (!cached) {
                        cJSON_ArrayForEach(v, file_imports) {
                            Json *p;
                            const char *alias = string(v, "alias"), *import_name = string(v, "name");
                            if (strcmp(alias, name) && strcmp(alias, "*"))
                                continue;
                            if (!strcmp(import_name, "*"))
                                import_name = name;
                            cJSON_ArrayForEach(p, get(v, "paths")) {
                                s = documents;
                                sqlite3_reset(s);
                                sqlite3_clear_bindings(s);
                                bind_text(s, 1, p->valuestring);
                                bind_text(s, 2, import_name);
                                while (step(s)) {
                                    Json *candidate = parse_json(column(s, 0));
                                    if (boolean(candidate, "exported"))
                                        add(matches, candidate);
                                }
                                sqlite3_reset(s);
                            }
                        }
                    }
                    if (!cached && cJSON_GetArraySize(file_imports)) {
                        sqlite3_reset(cache_imports);
                        sqlite3_clear_bindings(cache_imports);
                        bind_text(cache_imports, 1, name);
                        bind_text(cache_imports, 2, json_text(matches));
                        if (step(cache_imports))
                            fail("Unexpected import cache row");
                        sqlite3_reset(cache_imports);
                    }
                }
            }
            /* Match IDs are sorted and deduplicated, independent of input file order. */
            {
                size_t n = (size_t)cJSON_GetArraySize(matches), i = 0;
                char **ids = allocate(n * sizeof *ids);
                cJSON_ArrayForEach(doc, matches) ids[i++] = (char *)string(doc, "id");
                qsort(ids, n, sizeof *ids, string_compare);
                for (i = 0; i < n; ++i)
                    if (!i || strcmp(ids[i - 1], ids[i]))
                        add(candidates, cJSON_CreateString(ids[i]));
            }
            set(call, "candidates", candidates);
            if (cJSON_GetArraySize(candidates) == 1) {
                set(call, "target", clone(candidates->child));
                str(call, "evidence", "syntax: lexical scope or explicit import");
            } else {
                set(call, "target", cJSON_CreateNull());
                str(call, "evidence",
                    shadow ? "unresolved: shadowed identifier"
                    : cJSON_GetArraySize(candidates) > 1
                        ? "unresolved: ambiguous candidates"
                        : "unresolved: insufficient receiver/import information");
            }
            s = update;
            sqlite3_reset(s);
            sqlite3_clear_bindings(s);
            if (cJSON_IsString(get(call, "target"))) {
                bind_text(s, 1, string(call, "target"));
                bind_text(s, 2, bucket(string(call, "target")));
            }
            bind_text(s, 3, json_text(call));
            bind_number(s, 4, row);
            if (step(s))
                fail("Unexpected update row");
            sqlite3_reset(s);
            memory_reset(mark);
            ++count;
            if (progress && count < total && milliseconds() - last >= 5000) {
                fprintf(stderr, "[engine] Resolve call targets: %zu/%zu calls\n", count, total);
                last = milliseconds();
            }
        }
        memory_reset(batch_mark);
    }
    sqlite3_finalize(calls);
    sqlite3_finalize(shadows);
    sqlite3_finalize(documents);
    sqlite3_finalize(languages);
    sqlite3_finalize(imports);
    sqlite3_finalize(update);
    sqlite3_finalize(cached_imports);
    sqlite3_finalize(cache_imports);
    if (progress && count)
        fprintf(stderr, "[engine] Resolve call targets: %zu/%zu calls\n", count, total);
}
typedef struct {
    unsigned char *bytes;
    size_t size, capacity;
} Buffer;
static void append(Buffer *b, const void *bytes, size_t size) {
    if (!size)
        return;
    if (size > SIZE_MAX - b->size)
        fail("Postings size overflow");
    if (b->size + size > b->capacity) {
        size_t next = b->capacity ? b->capacity : 4096;
        while (next < b->size + size) {
            if (next > SIZE_MAX / 2)
                fail("Postings size overflow");
            next *= 2;
        }
        b->bytes = resize(b->bytes, b->size, next);
        b->capacity = next;
    }
    memcpy(b->bytes + b->size, bytes, size);
    b->size += size;
}
static void varint(Buffer *b, uint32_t value) {
    unsigned char byte;
    while (value >= 128) {
        byte = (unsigned char)((value & 127) | 128);
        append(b, &byte, 1);
        value >>= 7;
    }
    byte = (unsigned char)value;
    append(b, &byte, 1);
}
static void posting_string(Buffer *b, const char *value) {
    size_t n = strlen(value);
    if (n > UINT32_MAX)
        fail("Posting string too large");
    varint(b, (uint32_t)n);
    append(b, value, n);
}
static Block export_postings(const char *output, const char *key, int *present) {
    sqlite3_stmt *s =
        prepare("SELECT Term,count(*) FROM Terms WHERE Bucket=? GROUP BY Term ORDER BY Term");
    sqlite3_stmt *rows;
    Buffer data = {0};
    size_t count = 0;
    bind_text(s, 1, key);
    while (step(s))
        ++count;
    sqlite3_reset(s);
    *present = count != 0;
    if (count > UINT32_MAX)
        fail("Too many terms");
    append(&data, "GSP2", 4);
    varint(&data, (uint32_t)count);
    rows = prepare("SELECT Term,Id,Count FROM Terms WHERE Bucket=? ORDER BY Term,Id");
    bind_text(rows, 1, key);
    while (step(s)) {
        const char *term = column(s, 0);
        sqlite3_int64 n = sqlite3_column_int64(s, 1);
        sqlite3_int64 i;
        if (n > UINT32_MAX)
            fail("Too many postings");
        posting_string(&data, term);
        varint(&data, (uint32_t)n);
        for (i = 0; i < n; ++i) {
            if (!step(rows) || strcmp(term, column(rows, 0)))
                fail("Inconsistent term postings");
            posting_string(&data, column(rows, 1));
            varint(&data, (uint32_t)sqlite3_column_int64(rows, 2));
        }
    }
    sqlite3_finalize(rows);
    sqlite3_finalize(s);
    if (*present)
        return block(output, data.bytes, data.size);
    return (Block){{0}, 0};
}
static Json *query_array(const char *query, const char *a, const char *b) {
    sqlite3_stmt *s = prepare(query);
    Json *values = array();
    if (a)
        bind_text(s, 1, a);
    if (b)
        bind_text(s, 2, b);
    while (step(s))
        add(values, parse_json(column(s, 0)));
    sqlite3_finalize(s);
    return values;
}
static int file_compare(const void *a, const void *b) {
    return strcmp(string(*(Json *const *)a, "path"), string(*(Json *const *)b, "path"));
}
typedef struct {
    const char *output, *cache;
    int selected, force, skip_cache;
    size_t parsed, reused, skipped, diagnostic, file_count, total_length;
    sqlite3_int64 source_bytes;
} BuildState;

static Json *file_record(BuildState *build, const char *path, const char *bytes, size_t size,
                         const char *hash) {
    char *key = identity(EXTRACTOR ":records-v1", path, hash);
    char *cache_path = join(join(build->cache, copy_n(key, 2)), key);
    Json *record = NULL;
    int invalid = 0;
    if (!build->force && !build->skip_cache) {
        record = read_cache(cache_path);
        if (!record)
            record = read_cache(join(build->cache, key));
        if (record && !valid_cache(record, path, hash))
            record = NULL;
    }
    if (record) {
        ++build->reused;
        return record;
    }
    record = parse_source(path, source_utf8(bytes, size, &invalid), hash);
    if (invalid)
        add(get(record, "diagnostics"),
            cJSON_CreateString("Invalid UTF-8 was replaced; byte positions may differ from "
                               "original encoding"));
    if (!build->skip_cache) {
        char *temporary = format("%s.%ld.tmp", cache_path, (long)getpid());
        char *serialized = json_text(record);
        make_directory(join(build->cache, copy_n(key, 2)));
        write_file(temporary, serialized, strlen(serialized));
        if (rename(temporary, cache_path))
            fail("Cannot publish parser cache: %s", strerror(errno));
    }
    ++build->parsed;
    return record;
}

/* Process one file within the caller's allocation checkpoint. */
static void insert_file(BuildState *build, Json *file) {
    int fd;
    const char *path = required_string(file, "path"), *expected = string(file, "hash");
    size_t size = 0;
    int skippable = 0;
    char *bytes, *hash;
    Json *record;
    sqlite3_int64 offset = 0;
    if (!safe_path(path))
        fail("Unsafe source path: %s", path);
    fd = source_open(source_root, path, &skippable);
    if (fd < 0) {
        if (build->selected && !*expected && skippable) {
            ++build->skipped;
            return;
        }
        fail("%s: Source escapes snapshot or cannot be opened: %s", path, strerror(errno));
    }
    bytes = source_read(fd, build->selected && !*expected, &size);
    if (!bytes) {
        ++build->skipped;
        return;
    }
    hash = digest(bytes, size);
    if ((!build->selected || *expected) && strcmp(expected, hash))
        fail("Source changed during analysis: %s", path);
    if (memchr(bytes, 0, size)) {
        if (build->selected) {
            ++build->skipped;
            return;
        }
        fail("Binary source contains a NUL byte: %s", path);
    }
    if (spool) {
        off_t at = ftello(spool);
        if (at < 0)
            fail("Cannot seek source spool");
        offset = (sqlite3_int64)at;
        if (fwrite(bytes, 1, size, spool) != size)
            fail("Cannot write source spool");
    }
    record = file_record(build, path, bytes, size, hash);
    ++build->file_count;
    build->source_bytes += (sqlite3_int64)size;
    if (cJSON_GetArraySize(get(record, "diagnostics")))
        ++build->diagnostic;
    insert_record(record, build->output, offset, (sqlite3_int64)size, build->selected,
                  &build->total_length);
}

/* Export the committed index into immutable, content-addressed artifacts. */
static Json *export_index(const BuildState *build, const char *signature, int progress) {
    const char *output = build->output;
    Json *manifest, *languages, *postings, *documents, *graph, *catalog;
    unsigned partition;
    manifest = object();
    str(manifest, "extractor", EXTRACTOR);
    num(manifest, "version", FORMAT);
    if (!*signature) {
        /* Content identity is independent of timestamps and Git's current HEAD. */
        sqlite3_stmt *s = prepare("SELECT Path,Hash FROM Files ORDER BY Path");
        Buffer snapshot = {0};
        while (step(s)) {
            append(&snapshot, column(s, 0), strlen(column(s, 0)) + 1);
            append(&snapshot, column(s, 1), strlen(column(s, 1)) + 1);
        }
        sqlite3_finalize(s);
        signature = digest(snapshot.bytes, snapshot.size);
    }
    str(manifest, "signature", signature);
    {
        sqlite3_int64 count = scalar("SELECT count(*) FROM Documents");
        num(manifest, "documentCount", (double)count);
        num(manifest, "averageLength", count ? (double)build->total_length / (double)count : 0);
    }
    languages = array();
    {
        sqlite3_stmt *s = prepare("SELECT DISTINCT Language FROM Files ORDER BY Language");
        while (step(s))
            add(languages, cJSON_CreateString(column(s, 0)));
        sqlite3_finalize(s);
    }
    set(manifest, "languages", languages);
    postings = object();
    documents = object();
    graph = object();
    set(manifest, "postings", postings);
    set(manifest, "documents", documents);
    set(manifest, "graph", graph);
    if (progress)
        fprintf(stderr, "[engine] Export postings, documents and graph\n");
    for (partition = 0; partition < 256; ++partition) {
        char key[3];
        Block p, d, g;
        int has_p, has_d, has_g;
        Allocation *mark = memory_mark();
        Json *values;
        snprintf(key, sizeof key, "%02x", partition);
        p = export_postings(output, key, &has_p);
        values = query_array("SELECT Data FROM Documents WHERE Bucket=? ORDER BY Id", key, NULL);
        has_d = cJSON_GetArraySize(values) != 0;
        if (has_d)
            d = json_block(output, values);
        values = query_array("SELECT Data FROM Calls WHERE SourceBucket=? OR TargetBucket=? ORDER "
                             "BY Path,Byte,Source",
                             key, key);
        has_g = cJSON_GetArraySize(values) != 0;
        if (has_g)
            g = json_block(output, values);
        memory_reset(mark);
        if (has_p)
            set(postings, key, block_json(p));
        if (has_d)
            set(documents, key, block_json(d));
        if (has_g)
            set(graph, key, block_json(g));
    }
    catalog = object();
    {
        Allocation *mark = memory_mark();
        Block b;
        Json *seeds = query_array(
                 "WITH degree AS (SELECT Id,count(*) AS N FROM (SELECT Source AS Id FROM Calls "
                 "WHERE Target IS NOT NULL UNION ALL SELECT Target AS Id FROM Calls WHERE Target "
                 "IS NOT NULL) GROUP BY Id) SELECT d.Data FROM Documents d LEFT JOIN degree ON "
                 "degree.Id=d.Id WHERE d.Kind!='text' AND d.Parent IS NULL ORDER BY "
                 "coalesce(degree.N,0) DESC,d.Path,d.Name,d.Id LIMIT 80",
                 NULL, NULL),
             *doc;
        sql("CREATE TEMP TABLE EntitySeeds(Id TEXT PRIMARY KEY)");
        cJSON_ArrayForEach(doc, seeds) {
            sqlite3_stmt *s = prepare("INSERT INTO EntitySeeds VALUES(?)");
            bind_text(s, 1, string(doc, "id"));
            done(s);
        }
        set(catalog, "documents", seeds);
        set(catalog, "calls",
            query_array("SELECT c.Data FROM Calls c JOIN EntitySeeds s ON s.Id=c.Source JOIN "
                        "EntitySeeds t ON t.Id=c.Target ORDER BY c.Path,c.Byte",
                        NULL, NULL));
        b = json_block(output, catalog);
        memory_reset(mark);
        set(manifest, "entities", block_json(b));
    }
    {
        Allocation *mark = memory_mark();
        Block b = json_block(
            output,
            query_array("SELECT Data FROM Documents WHERE Parent IS NULL AND Kind IN "
                        "('struct','struct_specifier','struct_item','class','class_specifier',"
                        "'class_definition','class_declaration') ORDER BY Path,Name,Id",
                        NULL, NULL));
        memory_reset(mark);
        set(manifest, "records", block_json(b));
    }
    return manifest;
}

/* Prepare the staging database and optional source spool for a fresh build. */
static char *open_index(const char *root, const BuildState *build) {
    const char *output = build->output, *cache = build->cache;
    int skip_cache = build->skip_cache, selected = build->selected, fd;
    char *dbpath, *manifest_path;
    source_root = open(root, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (source_root < 0)
        fail("Cannot open source root: %s", strerror(errno));
    make_directory(join(output, "blocks"));
    if (!skip_cache)
        make_directory(cache);
    manifest_path = join(output, "manifest.json");
    if (access(manifest_path, F_OK) == 0)
        fail("Output already contains a manifest; choose a fresh output directory");
    dbpath = join(output, "build.sqlite");
    fd = open(dbpath, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0666);
    if (fd < 0)
        fail("Output already contains a build database, or cannot create it: %s", strerror(errno));
    close(fd);
    if (sqlite3_open(dbpath, &database) != SQLITE_OK)
        fail("Cannot open SQLite database");
    sql("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384;"
        "CREATE TABLE Files(Path TEXT PRIMARY KEY,Hash TEXT,Language TEXT,ContentOffset "
        "INTEGER,ContentLength INTEGER);"
        "CREATE TABLE Documents(Id TEXT PRIMARY KEY,Path TEXT,Name TEXT,Kind TEXT,Parent "
        "TEXT,Bucket TEXT,Data TEXT);"
        "CREATE INDEX Docs_Bucket ON Documents(Bucket);CREATE INDEX Docs_Name ON "
        "Documents(Path,Name);"
        "CREATE TABLE Calls(Source TEXT,Target TEXT,Path TEXT,Byte INTEGER,SourceBucket "
        "TEXT,TargetBucket TEXT,Data TEXT);"
        "CREATE INDEX Calls_SourceBucket ON Calls(SourceBucket);CREATE INDEX Calls_TargetBucket ON "
        "Calls(TargetBucket);"
        "CREATE INDEX Calls_Source ON Calls(Source);CREATE INDEX Calls_Target ON Calls(Target);"
        "CREATE TABLE Imports(Path TEXT,Data TEXT);CREATE INDEX Imports_Path ON Imports(Path);"
        "CREATE TABLE Bindings(Path TEXT,Name TEXT,Scope TEXT,Byte INTEGER,End INTEGER);CREATE "
        "INDEX Bindings_Name ON Bindings(Path,Name);"
        "CREATE TABLE Terms(Bucket TEXT,Term TEXT,Id TEXT,Count INTEGER);CREATE INDEX Terms_Bucket "
        "ON Terms(Bucket,Term);BEGIN;");
    if (selected) {
        spool = fopen(join(output, "source-content.bin"), "wb");
        if (!spool)
            fail("Cannot create source spool");
    }
    return manifest_path;
}

/* Parse files serially, then expose their records before resolving calls. */
static uint64_t insert_files(BuildState *build, Json *files, int progress) {
    Json *file;
    size_t processed = 0;
    uint64_t last;
    /* Serial parsing keeps the C implementation small. Sorting also makes source
     * spool offsets deterministic when callers submit the same files in a new order. */
    files = clone(files);
    sort_json(files, file_compare);
    uint64_t phase = last = milliseconds();
    if (progress)
        fprintf(stderr, "[engine] Parse and insert: 0/%d files\n", cJSON_GetArraySize(files));
    cJSON_ArrayForEach(file, files) {
        Allocation *mark = memory_mark();
        insert_file(build, file);
        memory_reset(mark);
        ++processed;
        if (progress &&
            (milliseconds() - last >= 5000 || processed == (size_t)cJSON_GetArraySize(files))) {
            fprintf(stderr,
                    "[engine] Parse and insert: %zu/%d files (%zu parsed, %zu cached, %zu skipped)\n",
                    processed, cJSON_GetArraySize(files), build->parsed, build->reused, build->skipped);
            last = milliseconds();
        }
    }
    if (spool) {
        int rc = fclose(spool);
        spool = NULL;
        if (rc)
            fail("Cannot flush source spool");
    }
    /* Publish the parsed snapshot for readers while resolution runs in its own
     * transaction. The manifest is still written only after a complete build. */
    sql("COMMIT; BEGIN;");
    return milliseconds() - phase;
}

Json *build_index(const Json *request) {
    uint64_t start = milliseconds(), phase;
    const char *root = required_string(request, "root"),
               *output = required_string(request, "output"),
               *cache = required_string(request, "cache");
    const char *signature = required_string(request, "signature");
    Json *files = get(request, "files"), *manifest, *stats;
    uint64_t parse_ms, resolve_ms, artifacts_ms;
    int selected = boolean(request, "selectTextFiles"), progress = boolean(request, "progress"),
        force = boolean(request, "force"), skip_cache = boolean(request, "skipParserCache");
    BuildState build = {.output = output, .cache = cache, .selected = selected,
                        .force = force, .skip_cache = skip_cache};
    char *manifest_path;
    if (!cJSON_IsArray(files))
        fail("Expected files array");
    if (!*root || !*output || !*cache)
        fail("Root, output and cache must be nonempty");
    manifest_path = open_index(root, &build);
    parse_ms = insert_files(&build, files, progress);
    phase = milliseconds();
    resolve_calls(progress);
    sql("COMMIT");
    resolve_ms = milliseconds() - phase;
    phase = milliseconds();
    manifest = export_index(&build, signature, progress);
    artifacts_ms = milliseconds() - phase;
    stats = object();
    set(manifest, "stats", stats);
    num(stats, "fileCount", (double)build.file_count);
    num(stats, "symbolCount",
        (double)scalar("SELECT count(*) FROM Documents WHERE Kind!='text' AND Parent IS NULL"));
    num(stats, "edgeCount", (double)scalar("SELECT count(*) FROM Calls WHERE Target IS NOT NULL"));
    num(stats, "parsedFiles", (double)build.parsed);
    num(stats, "reusedFiles", (double)build.reused);
    num(stats, "diagnosticFiles", (double)build.diagnostic);
    num(stats, "skippedFiles", (double)build.skipped);
    num(stats, "sourceBytes", (double)build.source_bytes);
    num(stats, "durationMs", (double)(milliseconds() - start));
    num(stats, "parseAndInsertMs", (double)parse_ms);
    num(stats, "resolveMs", (double)resolve_ms);
    num(stats, "artifactsMs", (double)artifacts_ms);
    sql("PRAGMA wal_checkpoint(TRUNCATE)");
    build_cleanup();
    {
        char *temporary = join(output, "manifest.json.tmp"), *serialized = json_text(manifest);
        write_file(temporary, serialized, strlen(serialized));
        if (rename(temporary, manifest_path))
            fail("Cannot publish manifest");
    }
    return manifest;
}
