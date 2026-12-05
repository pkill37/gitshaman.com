#define _POSIX_C_SOURCE 200809L
#include "indexer.h"
#include <locale.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static Json *version(void) {
    Json *v = object();
    num(v, "version", FORMAT);
    str(v, "extractor", EXTRACTOR);
    return v;
}
static Json *handle(Json *input) {
    const char *op = required_string(input, "op");
    Json *request = get(input, "request");
    if (!strcmp(op, "version"))
        return version();
    if (!strcmp(op, "build"))
        return build_index(request);
    if (!strcmp(op, "parse")) {
        const char *path = required_string(request, "path"),
                   *content = required_string(request, "content");
        return parse_source(path, content, digest(content, strlen(content)));
    }
    fail("Unknown operation: %s (supported: version, parse, build)", op);
    return NULL;
}
static int command(int argc, char **argv) {
    Json *result;
    if (setjmp(failure)) {
        build_cleanup();
        fprintf(stderr, "%s\n", error_message);
        memory_reset(NULL);
        return 1;
    }
    if (argc == 2 && !strcmp(argv[1], "--version"))
        result = version();
    else if (argc == 3 && !strcmp(argv[1], "build")) {
        char *bytes = read_file(argv[2], NULL);
        if (!bytes)
            fail("Cannot read build request: %s", argv[2]);
        result = build_index(parse_json(bytes));
    } else if ((argc == 4 || argc == 5) && !strcmp(argv[1], "index")) {
        const char *cache = argc == 5 ? argv[4] : format("%s.cache", argv[3]);
        result = build_index(repository_request(argv[2], argv[3], cache));
    } else {
        fprintf(stderr,
                "Usage: %s --version\n       %s index ROOT OUTPUT [CACHE]\n       %s build "
                "REQUEST.json\n       %s  # JSON-lines on stdin\n",
                argv[0], argv[0], argv[0], argv[0]);
        memory_reset(NULL);
        return 2;
    }
    puts(json_text(result));
    memory_reset(NULL);
    return 0;
}
static void rpc_line(const char *line) {
    Json *input, *response, *result;
    /* Keep id storage outside the operation checkpoint so errors can echo it. */
    Json *volatile id = NULL;
    if (setjmp(failure)) {
        build_cleanup();
        response = object();
        set(response, "id", id ? clone(id) : cJSON_CreateNull());
        str(response, "error", error_message);
    } else {
        input = parse_json(line);
        id = get(input, "id");
        result = handle(input);
        response = object();
        set(response, "id", id ? clone(id) : cJSON_CreateNull());
        set(response, "result", result);
    }
    puts(json_text(response));
    fflush(stdout);
    memory_reset(NULL);
}
int main(int argc, char **argv) {
    char *line = NULL;
    size_t capacity = 0;
    int bad;
    /* Identifier splitting uses POSIX wide-character classification. */
    if (!setlocale(LC_CTYPE, "C.UTF-8") && !setlocale(LC_CTYPE, "en_US.UTF-8"))
        setlocale(LC_CTYPE, "");
    json_init();
    if (argc > 1)
        return command(argc, argv);
    while (getline(&line, &capacity, stdin) >= 0)
        rpc_line(line);
    bad = ferror(stdin) || ferror(stdout);
    free(line);
    return bad ? 1 : 0;
}
