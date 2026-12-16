#include "indexer.h"
#include "tree_sitter/api.h"
#include <string.h>
#include <stdlib.h>
#include <ctype.h>

#define GRAMMAR(name) extern const TSLanguage *tree_sitter_##name(void)
GRAMMAR(c);
GRAMMAR(cpp);
GRAMMAR(rust);
GRAMMAR(python);
GRAMMAR(javascript);
GRAMMAR(typescript);
GRAMMAR(tsx);
GRAMMAR(go);
GRAMMAR(java);
GRAMMAR(php);
static TSParser *active_parser;
static TSTree *active_tree;
void parser_cleanup(void) {
    ts_tree_delete(active_tree);
    active_tree = NULL;
    ts_parser_delete(active_parser);
    active_parser = NULL;
}
static int one_of(const char *kind, const char *list) {
    size_t n = strlen(kind);
    const char *p = list;
    while (*p) {
        const char *end = strchr(p, '|');
        size_t length = end ? (size_t)(end - p) : strlen(p);
        if (length == n && !memcmp(kind, p, n))
            return 1;
        if (!end)
            break;
        p = end + 1;
    }
    return 0;
}
static TSNode field(TSNode n, const char *name) {
    return ts_node_child_by_field_name(n, name, (uint32_t)strlen(name));
}
static int exists(TSNode n) { return !ts_node_is_null(n); }
static int is(TSNode n, const char *kinds) { return exists(n) && one_of(ts_node_type(n), kinds); }
static char *text(TSNode n, const char *source) {
    if (!exists(n))
        return copy("");
    return copy_n(source + ts_node_start_byte(n), ts_node_end_byte(n) - ts_node_start_byte(n));
}
static TSNode name_node(TSNode n) {
    TSNode name = field(n, "name"), decl;
    unsigned i;
    if (exists(name))
        return name;
    decl = field(n, "declarator");
    for (i = 0; exists(decl) && i < 32; ++i) {
        TSNode next;
        if (is(decl,
               "identifier|field_identifier|type_identifier|qualified_identifier|destructor_name"))
            return decl;
        next = field(decl, "declarator");
        decl = exists(next) ? next : field(decl, "name");
    }
    return (TSNode){0};
}
static int definition(TSNode n) {
    if (is(n, "function_definition|function_item|function_declaration|method_definition|method_"
              "declaration|method_signature|constructor_declaration|class_definition|class_"
              "declaration|class_specifier|struct_item|struct_specifier|enum_item|enum_specifier|"
              "interface_declaration|type_alias_declaration|trait_item|function_signature"))
        return 1;
    return is(n, "variable_declarator") &&
           is(field(n, "value"), "arrow_function|function_expression");
}
static char *scopes(TSNode n, const char *source) {
    char **names = NULL, *result;
    size_t count = 0, size = 1, i;
    TSNode p;
    for (p = ts_node_parent(n); exists(p); p = ts_node_parent(p)) {
        if (definition(p) || is(p, "impl_item|namespace_definition|mod_item")) {
            TSNode name = name_node(p);
            char *value;
            if (!exists(name))
                name = field(p, "type");
            if (!exists(name))
                continue;
            value = text(name, source);
            names = resize(names, count * sizeof *names, (count + 1) * sizeof *names);
            names[count++] = value;
            size += strlen(value) + 2;
        }
    }
    result = allocate(size);
    result[0] = 0;
    for (i = count; i > 0; --i) {
        if (*result)
            strcat(result, "::");
        strcat(result, names[i - 1]);
    }
    return result;
}
static char *identifier(TSNode n, const char *source) {
    /* Iterative last-child descent mirrors the original extractor. */
    while (exists(n)) {
        TSNode name;
        uint32_t count;
        if (is(n, "identifier|field_identifier|property_identifier|type_identifier|name"))
            return text(n, source);
        name = field(n, "name");
        if (!exists(name))
            name = field(n, "field");
        if (!exists(name))
            name = field(n, "attribute");
        if (exists(name))
            return text(name, source);
        count = ts_node_named_child_count(n);
        if (!count)
            break;
        n = ts_node_named_child(n, count - 1);
    }
    return copy("");
}
static char *trim(char *s) {
    char *end;
    while (isspace((unsigned char)*s))
        ++s;
    end = s + strlen(s);
    while (end > s && isspace((unsigned char)end[-1]))
        --end;
    *end = 0;
    return s;
}
static char *unquote(char *s) {
    char *end;
    s = trim(s);
    end = s + strlen(s);
    while (*s && strchr("\"'<> ", *s))
        ++s;
    while (end > s && strchr("\"'<>", end[-1]))
        --end;
    *end = 0;
    return s;
}
static const TSLanguage *language(const char *path, const char **name) {
    static const struct {
        const char *extensions, *name;
        const TSLanguage *(*grammar)(void);
    } languages[] = {
        {"c|h", "c", tree_sitter_c},
        {"cc|cpp|cxx|hpp|hh|hxx", "cpp", tree_sitter_cpp},
        {"rs", "rust", tree_sitter_rust},
        {"py|pyi", "python", tree_sitter_python},
        {"js|mjs|cjs|jsx", "javascript", tree_sitter_javascript},
        {"ts|mts|cts", "typescript", tree_sitter_typescript},
        {"tsx", "typescript", tree_sitter_tsx},
        {"go", "go", tree_sitter_go},
        {"java", "java", tree_sitter_java},
        {"php", "php", tree_sitter_php},
    };
    const char *ext = strrchr(path, '.');
    size_t i;
    ext = ext ? ext + 1 : "";
    *name = "text";
    for (i = 0; i < sizeof languages / sizeof *languages; ++i) {
        if (one_of(ext, languages[i].extensions)) {
            *name = languages[i].name;
            return languages[i].grammar();
        }
    }
    return NULL;
}
typedef struct {
    size_t start, end;
} Range;
typedef struct {
    uint32_t start;
    char *id;
} Definition;
typedef struct {
    const char *path, *source, *language;
    size_t *newlines, newline_count;
    Json *record, *documents;
} Parse;
static size_t line_for(Parse *p, size_t byte) {
    size_t lo = 0, hi = p->newline_count;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (p->newlines[mid] < byte)
            lo = mid + 1;
        else
            hi = mid;
    }
    return lo + 1;
}
static void document(Parse *p, size_t start, size_t end, const char *name, const char *qualified,
                     const char *scope, const char *kind, const char *signature,
                     const char *primary, size_t part, int exported) {
    Json *d = object(), *words;
    char *content = copy_n(p->source + start, end - start), *hash = digest(content, end - start),
         *id;
    if (!strcmp(kind, "text")) {
        if (!*trim(copy(content)))
            return;
        id = identity(p->path, "text", hash);
    } else if (!part)
        id = copy(primary);
    else {
        size_t a = strlen(primary), b = strlen(hash);
        char *bytes = allocate(a + b + 1);
        memcpy(bytes, primary, a + 1);
        memcpy(bytes + a + 1, hash, b);
        id = digest(bytes, a + b + 1);
    }
    str(d, "id", id);
    str(d, "path", p->path);
    str(d, "name", name);
    str(d, "qualifiedName", qualified);
    str(d, "scope", scope);
    str(d, "kind", kind);
    str(d, "language", p->language);
    num(d, "startLine", line_for(p, start));
    num(d, "endLine", line_for(p, end ? end - 1 : 0));
    num(d, "startByte", (double)start);
    num(d, "endByte", (double)end);
    str(d, "signature", signature);
    set(d, "parentId",
        part && strcmp(kind, "text") ? cJSON_CreateString(primary) : cJSON_CreateNull());
    str(d, "contentHash", hash);
    words = terms(content);
    num(d, "length", cJSON_GetArraySize(words));
    /* Rust omits empty content, although an empty symbol can still be metadata. */
    if (*content)
        str(d, "content", content);
    set(d, "exported", cJSON_CreateBool(exported));
    add(p->documents, d);
}
static int range_compare(const void *a, const void *b) {
    const Range *x = a, *y = b;
    if (x->start != y->start)
        return x->start < y->start ? -1 : 1;
    return (x->end > y->end) - (x->end < y->end);
}
static int size_compare(const void *a, const void *b) {
    size_t x = *(const size_t *)a, y = *(const size_t *)b;
    return (x > y) - (x < y);
}
static void chunks(Parse *p, TSNode node, size_t start, size_t end, const char *name,
                   const char *qualified, const char *scope, const char *kind,
                   const char *signature, const char *primary, int exported) {
    size_t *bounds, count = 0, i, from = start, part = 0;
    TSNode body = exists(node) ? field(node, "body") : (TSNode){0};
    uint32_t children = exists(body) ? ts_node_named_child_count(body) : 0, j;
    bounds = allocate(((size_t)children + 2) * sizeof *bounds);
    bounds[count++] = start;
    if (end - start > 8192)
        for (j = 0; j < children; ++j)
            bounds[count++] = ts_node_end_byte(ts_node_named_child(body, j));
    bounds[count++] = end;
    qsort(bounds, count, sizeof *bounds, size_compare);
    for (i = 0; i < count; ++i) {
        size_t boundary = bounds[i], to;
        if (boundary <= from || boundary - from <= 8192)
            continue;
        /* Prefer the final newline only when the whole prefix fits in one chunk. */
        to = boundary;
        while (to > from && p->source[to - 1] != '\n')
            --to;
        if (to > from && to - from <= 8192) {
            document(p, from, to, name, qualified, scope, kind, signature, primary, part++,
                     exported);
            from = to;
        }
        while (boundary - from > 8192) {
            size_t newline;
            to = from + 8192;
            while (((unsigned char)p->source[to] & 0xc0) == 0x80)
                --to;
            newline = to;
            while (newline > from && p->source[newline - 1] != '\n')
                --newline;
            if (newline > from + 1)
                to = newline;
            document(p, from, to, name, qualified, scope, kind, signature, primary, part++,
                     exported);
            from = to;
        }
    }
    if (from < end)
        document(p, from, end, name, qualified, scope, kind, signature, primary, part, exported);
}
static TSNode first_identifier(TSNode node) {
    TSTreeCursor cursor;
    TSNode result = {0};
    if (!exists(node))
        return result;
    cursor = ts_tree_cursor_new(node);
    for (;;) {
        TSNode n = ts_tree_cursor_current_node(&cursor);
        if (is(n, "identifier")) {
            result = n;
            break;
        }
        if (ts_tree_cursor_goto_first_child(&cursor))
            continue;
        while (!ts_tree_cursor_goto_next_sibling(&cursor)) {
            if (!ts_tree_cursor_goto_parent(&cursor))
                goto done;
        }
    }
done:
    ts_tree_cursor_delete(&cursor);
    return result;
}
static int doc_compare(const void *a, const void *b) {
    const Json *x = *(Json *const *)a, *y = *(Json *const *)b;
    int order = strcmp(string(x, "id"), string(y, "id"));
    if (order)
        return order;
    /* Rust's stable sort retains source order for duplicate identities (for
     * example repeated comment gaps). SQLite keeps the first such document. */
    return (number(x, "startByte") > number(y, "startByte")) -
           (number(x, "startByte") < number(y, "startByte"));
}
static void add_import(Json *imports, const char *module, const char *name, const char *alias) {
    Json *v = object();
    str(v, "module", module);
    str(v, "name", name);
    str(v, "alias", alias);
    add(imports, v);
}
/* Retain named nodes in source order for the definition and call passes. */
static TSNode *named_nodes(TSNode root, size_t *count) {
    TSTreeCursor cursor = ts_tree_cursor_new(root);
    TSNode *nodes = NULL;
    size_t capacity = 0;
    *count = 0;
    for (;;) {
        TSNode node = ts_tree_cursor_current_node(&cursor);
        if (ts_node_is_named(node)) {
            if (*count == capacity) {
                size_t next = capacity ? capacity * 2 : 256;
                nodes = resize(nodes, *count * sizeof *nodes, next * sizeof *nodes);
                capacity = next;
            }
            nodes[(*count)++] = node;
        }
        if (ts_tree_cursor_goto_first_child(&cursor))
            continue;
        while (!ts_tree_cursor_goto_next_sibling(&cursor)) {
            if (!ts_tree_cursor_goto_parent(&cursor)) {
                ts_tree_cursor_delete(&cursor);
                return nodes;
            }
        }
    }
}
Json *parse_source(const char *path, const char *source, const char *hash) {
    Parse p = {0};
    const TSLanguage *grammar;
    size_t size = strlen(source), i, node_count = 0, def_count = 0;
    TSNode *nodes = NULL;
    Definition *defs;
    Json *calls = array(), *imports = array(), *bindings = array(), *diagnostics = array(), *d;
    Range *covered;
    size_t covered_count, end;
    p.path = path;
    p.source = source;
    grammar = language(path, &p.language);
    p.record = object();
    p.documents = array();
    str(p.record, "path", path);
    str(p.record, "hash", hash);
    str(p.record, "language", p.language);
    set(p.record, "documents", p.documents);
    set(p.record, "calls", calls);
    set(p.record, "imports", imports);
    set(p.record, "bindings", bindings);
    set(p.record, "diagnostics", diagnostics);
    if (size > UINT32_MAX)
        fail("Tree-sitter source exceeds 4 GiB: %s", path);
    p.newlines = allocate((size + 1) * sizeof *p.newlines);
    for (i = 0; i < size; ++i)
        if (source[i] == '\n')
            p.newlines[p.newline_count++] = i;
    if (grammar) {
        active_parser = ts_parser_new();
        if (!active_parser || !ts_parser_set_language(active_parser, grammar))
            fail("Unsupported grammar: %s", path);
        active_tree = ts_parser_parse_string(active_parser, NULL, source, (uint32_t)size);
        if (!active_tree)
            fail("Parser cancelled: %s", path);
        if (ts_node_has_error(ts_tree_root_node(active_tree)))
            add(diagnostics, cJSON_CreateString("Tree-sitter error nodes: extraction is partial"));
        nodes = named_nodes(ts_tree_root_node(active_tree), &node_count);
    }
    defs = allocate(node_count * sizeof *defs);
    for (i = 0; i < node_count; ++i) {
        TSNode n = nodes[i], name, body;
        char *label, *scope, *qualified, *signature, *primary;
        size_t start, signature_end, to;
        int container;
        if (!definition(n))
            continue;
        /* A forward declaration or a struct used as a type is not a definition. */
        if (is(n, "struct_specifier|class_specifier") && !exists(field(n, "body")))
            continue;
        name = name_node(n);
        if (!exists(name) && is(n, "struct_specifier") &&
            is(ts_node_parent(n), "type_definition"))
            name = name_node(ts_node_parent(n));
        if (!exists(name))
            continue;
        label = text(name, source);
        scope = scopes(n, source);
        qualified = *scope ? format("%s::%s", scope, label) : label;
        body = field(n, "body");
        start = ts_node_start_byte(n);
        signature_end = exists(body) ? ts_node_start_byte(body) : ts_node_end_byte(n);
        if (signature_end > start + 1024)
            signature_end = start + 1024;
        while (signature_end > start && ((unsigned char)source[signature_end] & 0xc0) == 0x80)
            --signature_end;
        signature = trim(copy_n(source + start, signature_end - start));
        primary = identity(path, qualified, signature);
        if (def_count && defs[def_count - 1].start == start)
            defs[def_count - 1].id = primary;
        else
            defs[def_count++] = (Definition){(uint32_t)start, primary};
        container = is(n, "class_definition|class_declaration|class_specifier|struct_item|"
                          "struct_specifier|interface_declaration|trait_item");
        to = container && exists(body) ? signature_end : ts_node_end_byte(n);
        chunks(&p, n, start, to, label, qualified, scope, ts_node_type(n), signature, primary,
               strncmp(signature, "static ", 7) != 0);
    }
    for (i = 0; i < node_count; ++i) {
        TSNode n = nodes[i];
        if (is(n, "call_expression|call|method_invocation|function_call_expression|member_call_"
                  "expression")) {
            TSNode fn = field(n, "function"), parent;
            const char *origin = NULL;
            if (!exists(fn))
                fn = field(n, "name");
            if (exists(fn)) {
                for (parent = ts_node_parent(n); exists(parent); parent = ts_node_parent(parent)) {
                    size_t lo = 0, hi = def_count;
                    uint32_t byte = ts_node_start_byte(parent);
                    while (lo < hi) {
                        size_t mid = lo + (hi - lo) / 2;
                        if (defs[mid].start < byte)
                            lo = mid + 1;
                        else
                            hi = mid;
                    }
                    if (lo < def_count && defs[lo].start == byte) {
                        origin = defs[lo].id;
                        break;
                    }
                }
                if (origin) {
                    Json *call = object();
                    TSNode receiver = field(n, "object");
                    str(call, "source", origin);
                    str(call, "path", path);
                    str(call, "name", identifier(fn, source));
                    str(call, "expression",
                        exists(receiver) ? format("%s.%s", text(receiver, source), text(fn, source))
                                         : text(fn, source));
                    num(call, "line", ts_node_start_point(n).row + 1);
                    num(call, "byte", ts_node_start_byte(n));
                    str(call, "scope", scopes(n, source));
                    set(call, "target", cJSON_CreateNull());
                    set(call, "candidates", array());
                    str(call, "evidence", "unresolved");
                    add(calls, call);
                }
            }
        }
        if (is(n, "import_statement") && one_of(p.language, "typescript|javascript")) {
            TSNode module = field(n, "source");
            size_t j = i + 1, limit;
            while (j < node_count && ts_node_start_byte(nodes[j]) < ts_node_end_byte(n))
                ++j;
            limit = j;
            /* The Rust extractor visits import specifiers from right to left. */
            while (limit > i + 1) {
                TSNode spec = nodes[--limit], name = field(spec, "name"),
                       alias = field(spec, "alias");
                if (is(spec, "import_specifier") && exists(module) && exists(name))
                    add_import(imports, unquote(text(module, source)), text(name, source),
                               text(exists(alias) ? alias : name, source));
            }
        }
        if (is(n, "preproc_include") && exists(field(n, "path")))
            add_import(imports, unquote(text(field(n, "path"), source)), "*", "*");
        if (is(n, "use_declaration")) {
            char *raw = trim(text(n, source)), *alias, *name;
            size_t length;
            if (!strncmp(raw, "pub ", 4))
                raw += 4;
            if (!strncmp(raw, "use ", 4))
                raw += 4;
            length = strlen(raw);
            if (length && raw[length - 1] == ';')
                raw[length - 1] = 0;
            if (!strchr(raw, '{') && !strchr(raw, '*')) {
                alias = strstr(raw, " as ");
                if (alias) {
                    *alias = 0;
                    alias += 4;
                }
                name = raw;
                for (;;) {
                    char *next = strstr(name, "::");
                    if (!next)
                        break;
                    name = next + 2;
                }
                add_import(imports, raw, name, alias ? alias : name);
            }
        }
        if (is(n, "let_declaration|variable_declarator|parameter|default_parameter|typed_parameter|"
                  "parameter_declaration|required_parameter|optional_parameter|formal_parameter|"
                  "simple_parameter") &&
            !definition(n)) {
            TSNode name = field(n, "name"), parent;
            size_t to = size;
            if (!exists(name))
                name = field(n, "pattern");
            if (!exists(name))
                name = first_identifier(field(n, "declarator"));
            if (is(name, "identifier|name")) {
                Json *binding = object();
                for (parent = ts_node_parent(n); exists(parent); parent = ts_node_parent(parent)) {
                    if (is(parent, "block|statement_block|function_body")) {
                        to = ts_node_end_byte(parent);
                        break;
                    }
                }
                str(binding, "name", text(name, source));
                str(binding, "scope", scopes(n, source));
                num(binding, "byte", ts_node_start_byte(n));
                num(binding, "end", (double)to);
                add(bindings, binding);
            }
        }
    }
    covered_count = (size_t)cJSON_GetArraySize(p.documents);
    covered = allocate(covered_count * sizeof *covered);
    i = 0;
    cJSON_ArrayForEach(d, p.documents) covered[i++] =
        (Range){(size_t)number(d, "startByte"), (size_t)number(d, "endByte")};
    qsort(covered, covered_count, sizeof *covered, range_compare);
    end = 0;
    for (i = 0; i <= covered_count; ++i) {
        size_t start = i < covered_count ? covered[i].start : size;
        if (start > end)
            chunks(&p, (TSNode){0}, end, start, path, path, "", "text", "", "", 0);
        if (i < covered_count && covered[i].end > end)
            end = covered[i].end;
    }
    sort_json(p.documents, doc_compare);
    parser_cleanup();
    return p.record;
}
