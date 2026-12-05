#ifndef GITSHAMAN_INDEXER_H
#define GITSHAMAN_INDEXER_H

#include <stddef.h>
#include <stdint.h>
#include <setjmp.h>
#include "cJSON.h"

#define EXTRACTOR "tree-sitter-v2.1"
#define FORMAT 2

typedef cJSON Json;
typedef struct Allocation Allocation;
extern jmp_buf failure;
extern char error_message[1024];
void fail(const char *format, ...);
void *allocate(size_t size);
void *resize(void *old, size_t old_size, size_t size);
Allocation *memory_mark(void);
void memory_reset(Allocation *mark);
char *copy_n(const char *text, size_t size);
char *copy(const char *text);
char *format(const char *fmt, ...);
char *join(const char *directory, const char *name);
char *read_file(const char *path, size_t *size);
void write_file(const char *path, const void *bytes, size_t size);
void make_directory(const char *path);
void sha256(const void *bytes, size_t size, char result[65]);
char *digest(const void *bytes, size_t size);
char *identity(const char *a, const char *b, const char *c);
char *bucket(const char *key);
uint64_t milliseconds(void);

Json *object(void);
Json *array(void);
Json *get(const Json *value, const char *key);
const char *string(const Json *value, const char *key);
const char *required_string(const Json *value, const char *key);
double number(const Json *value, const char *key);
int boolean(const Json *value, const char *key);
void set(Json *value, const char *key, Json *child);
void str(Json *value, const char *key, const char *text);
void num(Json *value, const char *key, double n);
void add(Json *value, Json *child);
Json *clone(const Json *value);
Json *parse_json(const char *text);
char *json_text(const Json *value);
void json_init(void);
Json *terms(const char *text);
void sort_json(Json *value, int (*compare)(const void *, const void *));
Json *parse_source(const char *path, const char *source, const char *hash);
void parser_cleanup(void);
Json *build_index(const Json *request);
void build_cleanup(void);
int source_open(int root, const char *path, int *skippable);
char *source_read(int fd, int text_only, size_t *size);
int safe_path(const char *path);
char *source_utf8(const char *bytes, size_t size, int *invalid);
Json *repository_request(const char *root, const char *output, const char *cache);

#endif
