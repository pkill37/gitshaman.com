CC = cc
CFLAGS = -O2 -g
CPPFLAGS =
LDFLAGS =
LDLIBS = -lm -pthread
BUILD = build

INCLUDES = -Isrc -Ivendor -Ivendor/sqlite -Ivendor/tree-sitter/include
WARNINGS = -Wall -Wextra -Wpedantic
STANDARD = -std=c99 -D_POSIX_C_SOURCE=200809L -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE
SOURCES = src/main.c src/util.c src/sha256.c src/terms.c src/source.c src/parser.c src/index.c
OBJECTS = $(SOURCES:src/%.c=$(BUILD)/%.o)
GRAMMARS = c cpp rust python javascript typescript tsx go java php
GRAMMAR_OBJECTS = $(GRAMMARS:%=$(BUILD)/grammar-%.o)
SCANNERS = cpp rust python javascript typescript tsx php
SCANNER_OBJECTS = $(SCANNERS:%=$(BUILD)/scanner-%.o)
VENDOR_OBJECTS = $(BUILD)/tree-sitter.o $(BUILD)/sqlite.o $(BUILD)/cJSON.o $(GRAMMAR_OBJECTS) $(SCANNER_OBJECTS)
BINARY = $(BUILD)/gitshaman-indexer
VENDOR_HEADERS = $(wildcard vendor/tree-sitter/src/*.h vendor/tree-sitter/src/unicode/*.h vendor/tree-sitter/include/tree_sitter/*.h vendor/tree-sitter-*/src/tree_sitter/*.h vendor/tree-sitter-*/common/*.h vendor/tree-sitter-typescript/*/src/tree_sitter/*.h vendor/tree-sitter-php/php/src/tree_sitter/*.h)

all: $(BINARY)

$(BUILD)/tree-sitter.o $(GRAMMAR_OBJECTS) $(SCANNER_OBJECTS): $(VENDOR_HEADERS)
$(GRAMMAR_OBJECTS) $(SCANNER_OBJECTS): src/c99-compat.h
$(BUILD)/sqlite.o: vendor/sqlite/sqlite3.h

$(BUILD):
	mkdir -p $(BUILD)

$(BINARY): $(OBJECTS) $(VENDOR_OBJECTS)
	$(CC) $(LDFLAGS) -o $@ $(OBJECTS) $(VENDOR_OBJECTS) $(LDLIBS)

$(BUILD)/%.o: src/%.c src/indexer.h | $(BUILD)
	$(CC) $(CPPFLAGS) $(INCLUDES) $(CFLAGS) $(STANDARD) $(WARNINGS) -c $< -o $@

$(BUILD)/tree-sitter.o: vendor/tree-sitter/src/lib.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(INCLUDES) -Ivendor/tree-sitter/src $(CFLAGS) $(STANDARD) -c $< -o $@

$(BUILD)/sqlite.o: vendor/sqlite/sqlite3.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -DSQLITE_THREADSAFE=1 -DSQLITE_OMIT_LOAD_EXTENSION -c $< -o $@

$(BUILD)/cJSON.o: vendor/cJSON.c vendor/cJSON.h | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -c $< -o $@

$(BUILD)/grammar-%.o: vendor/tree-sitter-%/src/parser.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -include src/c99-compat.h -Ivendor/tree-sitter-$*/src -c $< -o $@

$(BUILD)/scanner-%.o: vendor/tree-sitter-%/src/scanner.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -include src/c99-compat.h -Ivendor/tree-sitter-$*/src -c $< -o $@

$(BUILD)/grammar-typescript.o: vendor/tree-sitter-typescript/typescript/src/parser.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -Ivendor/tree-sitter-typescript/typescript/src -c $< -o $@
$(BUILD)/grammar-tsx.o: vendor/tree-sitter-typescript/tsx/src/parser.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -Ivendor/tree-sitter-typescript/tsx/src -c $< -o $@
$(BUILD)/scanner-typescript.o: vendor/tree-sitter-typescript/typescript/src/scanner.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -Ivendor/tree-sitter-typescript/typescript/src -c $< -o $@
$(BUILD)/scanner-tsx.o: vendor/tree-sitter-typescript/tsx/src/scanner.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -Ivendor/tree-sitter-typescript/tsx/src -c $< -o $@
$(BUILD)/grammar-php.o: vendor/tree-sitter-php/php/src/parser.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -Ivendor/tree-sitter-php/php/src -c $< -o $@
$(BUILD)/scanner-php.o: vendor/tree-sitter-php/php/src/scanner.c | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(STANDARD) -Ivendor/tree-sitter-php/php/src -c $< -o $@

test: $(BINARY)
	python3 -m unittest discover -s tests -v

sanitize:
	$(MAKE) BUILD=build-sanitize CFLAGS='-O1 -g -fsanitize=address,undefined -fno-omit-frame-pointer' LDFLAGS='-fsanitize=address,undefined' all
	INDEXER_BINARY=build-sanitize/gitshaman-indexer python3 -m unittest discover -s tests -v

clean:
	rm -rf build build-sanitize

.PHONY: all test sanitize clean
