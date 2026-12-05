#define _POSIX_C_SOURCE 200809L
#include "indexer.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

/* Walk descriptor-relative paths so neither a file nor an intermediate directory
 * can redirect a source read through a symlink. O_NONBLOCK also avoids FIFO hangs. */
int source_open(int root, const char *path, int *skippable) {
    char *parts = copy(path), *part = parts, *slash;
    int parent = dup(root), fd = -1, saved;
    *skippable = 0;
    if (parent < 0)
        fail("Cannot duplicate source directory: %s", strerror(errno));
    for (;;) {
        slash = strchr(part, '/');
        if (slash)
            *slash = 0;
        fd = openat(parent, part,
                    O_RDONLY | O_NOFOLLOW | O_CLOEXEC | (slash ? O_DIRECTORY : O_NONBLOCK));
        saved = errno;
        close(parent);
        if (fd < 0) {
            *skippable = saved == ENOENT || saved == ELOOP || saved == ENOTDIR;
            errno = saved;
            return -1;
        }
        if (!slash)
            break;
        parent = fd;
        part = slash + 1;
    }
    {
        struct stat st;
        if (fstat(fd, &st)) {
            saved = errno;
            close(fd);
            errno = saved;
            return -1;
        }
        if (!S_ISREG(st.st_mode)) {
            close(fd);
            *skippable = 1;
            errno = EINVAL;
            return -1;
        }
    }
    return fd;
}
char *source_read(int fd, int text_only, size_t *size) {
    size_t used = 0, capacity = 65536;
    char *bytes = allocate(capacity + 1);
    for (;;) {
        ssize_t n;
        if (capacity - used < 65536) {
            size_t next = capacity * 2;
            if (next < capacity) {
                close(fd);
                fail("Source too large");
            }
            bytes = resize(bytes, used, next + 1);
            capacity = next;
        }
        n = read(fd, bytes + used, capacity - used);
        if (n < 0 && errno == EINTR)
            continue;
        if (n < 0) {
            int saved = errno;
            close(fd);
            fail("Cannot read source: %s", strerror(saved));
        }
        if (!n)
            break;
        if (text_only && memchr(bytes + used, 0, (size_t)n)) {
            close(fd);
            return NULL;
        }
        used += (size_t)n;
    }
    close(fd);
    bytes[used] = 0;
    *size = used;
    return bytes;
}
int safe_path(const char *path) {
    const char *p = path, *start = path;
    if (!*p || *p == '/')
        return 0;
    /* source_open uses POSIX openat: only '/' separates components.
     * Backslashes are literal filename bytes, including in AOSP test fixtures. */
    for (;; ++p) {
        if (*p == '/' || !*p) {
            size_t n = (size_t)(p - start);
            if (!n || (n == 1 && start[0] == '.') || (n == 2 && !memcmp(start, "..", 2)))
                return 0;
            if (!*p)
                return 1;
            start = p + 1;
        }
    }
}
/* Repair UTF-8 before parsing, as String::from_utf8_lossy did. Keep the original
 * byte hash/spool; document byte positions describe the repaired source. */
char *source_utf8(const char *bytes, size_t size, int *invalid) {
    size_t i = 0, used = 0;
    char *out = allocate(size * 3 + 1);
    *invalid = 0;
    while (i < size) {
        unsigned char c = (unsigned char)bytes[i];
        size_t n = 1, j;
        if (c >= 0xc2 && c <= 0xdf)
            n = 2;
        else if (c >= 0xe0 && c <= 0xef)
            n = 3;
        else if (c >= 0xf0 && c <= 0xf4)
            n = 4;
        else if (c >= 0x80)
            n = 0;
        if (n > 1) {
            for (j = 1; j < n && i + j < size; ++j) {
                unsigned char next = (unsigned char)bytes[i + j];
                if (next < 0x80 || next > 0xbf ||
                    (j == 1 && ((c == 0xe0 && next < 0xa0) || (c == 0xed && next >= 0xa0) ||
                                (c == 0xf0 && next < 0x90) || (c == 0xf4 && next >= 0x90))))
                    break;
            }
            if (j < n) {
                n = 0; /* Consume the valid prefix of an incomplete sequence. */
                memcpy(out + used, "\xef\xbf\xbd", 3);
                used += 3;
                i += j;
                *invalid = 1;
                continue;
            }
        }
        if (!n) {
            memcpy(out + used, "\xef\xbf\xbd", 3);
            used += 3;
            ++i;
            *invalid = 1;
        } else {
            memcpy(out + used, bytes + i, n);
            used += n;
            i += n;
        }
    }
    out[used] = 0;
    return out;
}
/* Git may list our own previous output as untracked files. Resolve the CLI
 * destinations first and exclude those subtrees before collecting candidates. */
static const char *relative_destination(const char *root, const char *destination) {
    size_t n = strlen(root);
    if (!strcmp(root, destination))
        fail("Output/cache must differ from the source root");
    if (!strncmp(root, destination, n) && destination[n] == '/')
        return destination + n + 1;
    return NULL;
}
static int within(const char *path, const char *directory) {
    size_t n;
    if (!directory)
        return 0;
    n = strlen(directory);
    return !strcmp(path, directory) || (!strncmp(path, directory, n) && path[n] == '/');
}
static int metadata_path(const char *path) {
    const char *p = path;
    do {
        if (!strncmp(p, "._", 2) || !strncmp(p, "__MACOSX/", 9) || !strcmp(p, "__MACOSX") ||
            !strcmp(p, ".DS_Store") || !strncmp(p, ".DS_Store/", 10))
            return 1;
        p = strchr(p, '/');
    } while (p && ++p);
    return 0;
}
Json *repository_request(const char *root, const char *output, const char *cache) {
    char canonical_root[PATH_MAX], canonical_output[PATH_MAX], canonical_cache[PATH_MAX];
    const char *output_relative, *cache_relative;
    int pipes[2], status;
    pid_t pid;
    FILE *stream;
    char *line = NULL;
    size_t capacity = 0;
    ssize_t n;
    Json *request = object(), *files = array();
    make_directory(output);
    make_directory(cache);
    if (!realpath(root, canonical_root) || !realpath(output, canonical_output) ||
        !realpath(cache, canonical_cache))
        fail("Cannot resolve repository/output/cache paths");
    root = canonical_root;
    output = canonical_output;
    cache = canonical_cache;
    output_relative = relative_destination(root, output);
    cache_relative = relative_destination(root, cache);
    if (pipe(pipes))
        fail("Cannot create Git pipe: %s", strerror(errno));
    pid = fork();
    if (pid < 0) {
        close(pipes[0]);
        close(pipes[1]);
        fail("Cannot start Git");
    }
    if (!pid) {
        close(pipes[0]);
        if (dup2(pipes[1], STDOUT_FILENO) < 0)
            _exit(127);
        close(pipes[1]);
        execlp("git", "git", "-C", root, "ls-files", "-z", "--cached", "--others",
               "--exclude-standard", (char *)NULL);
        _exit(127);
    }
    close(pipes[1]);
    stream = fdopen(pipes[0], "r");
    if (!stream) {
        close(pipes[0]);
        waitpid(pid, &status, 0);
        fail("Cannot read Git output");
    }
    while ((n = getdelim(&line, &capacity, 0, stream)) >= 0) {
        Json *f;
        if (n < 2 || metadata_path(line) || within(line, output_relative) ||
            within(line, cache_relative))
            continue;
        f = object();
        str(f, "path", line);
        add(files, f);
    }
    free(line);
    {
        int bad = ferror(stream);
        fclose(stream);
        while (waitpid(pid, &status, 0) < 0)
            if (errno != EINTR)
                fail("Cannot wait for Git");
        if (bad || !WIFEXITED(status) || WEXITSTATUS(status))
            fail("git ls-files failed; expected a Git repository");
    }
    str(request, "root", root);
    str(request, "output", output);
    str(request, "cache", cache);
    /* The final signature is derived from selected paths/hashes during the build. */
    str(request, "signature", "");
    set(request, "files", files);
    set(request, "selectTextFiles", cJSON_CreateTrue());
    set(request, "progress", cJSON_CreateTrue());
    return request;
}
