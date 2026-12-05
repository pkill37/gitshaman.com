#define _POSIX_C_SOURCE 200809L
#include "indexer.h"
#include <string.h>
#include <wchar.h>
#include <wctype.h>
#include <limits.h>

static char *lower(const wchar_t *s, size_t n) {
    char *result = allocate(n * MB_LEN_MAX + 1), *out = result;
    mbstate_t state = {0};
    size_t i;
    for (i = 0; i < n; ++i) {
        char bytes[MB_LEN_MAX];
        size_t used = wcrtomb(bytes, towlower(s[i]), &state);
        if (used == (size_t)-1)
            fail("Cannot encode identifier");
        memcpy(out, bytes, used);
        out += used;
    }
    *out = 0;
    return result;
}
Json *terms(const char *text) {
    size_t size = strlen(text), count = 0, i, start = 0;
    wchar_t *word = allocate((size + 1) * sizeof *word);
    Json *result = array();
    mbstate_t state = {0};
    const char *p = text, *end = text + size;
    /* Decode once. Invalid input is a separator; source parsing normally repairs it. */
    while (*p) {
        wchar_t c;
        size_t n =
            mbrtowc(&c, p, (size_t)(end - p) > MB_LEN_MAX ? MB_LEN_MAX : (size_t)(end - p), &state);
        if (n == (size_t)-1 || n == (size_t)-2) {
            c = L' ';
            n = 1;
            memset(&state, 0, sizeof state);
        }
        word[count++] = c;
        p += n;
    }
    word[count++] = L' ';
    for (i = 0; i < count; ++i) {
        if (iswalnum(word[i]) || word[i] == L'_')
            continue;
        if (i > start) {
            size_t j, part = start, pieces = 0;
            Json *parts = array(), *item;
            add(result, cJSON_CreateString(lower(word + start, i - start)));
            for (j = start; j <= i; ++j) {
                int boundary = j == i || word[j] == L'_' ||
                               (iswupper(word[j]) && j > start &&
                                (iswlower(word[j - 1]) || (j + 1 < i && iswlower(word[j + 1]))));
                if (boundary) {
                    if (j > part) {
                        add(parts, cJSON_CreateString(lower(word + part, j - part)));
                        ++pieces;
                    }
                    part = (j < i && word[j] == L'_') ? j + 1 : j;
                }
            }
            if (pieces > 1)
                cJSON_ArrayForEach(item, parts) add(result, clone(item));
        }
        start = i + 1;
    }
    return result;
}
