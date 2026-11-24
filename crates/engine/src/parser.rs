use crate::{blocks::terms, model::*};
use std::collections::BTreeMap;
use tree_sitter::{Language, Node, Parser};

pub fn language(path: &str) -> (&'static str, Option<Language>) {
    match path.rsplit('.').next().unwrap_or("") {
        "c" | "h" => ("c", Some(tree_sitter_c::LANGUAGE.into())),
        "cc" | "cpp" | "cxx" | "hpp" | "hh" | "hxx" => {
            ("cpp", Some(tree_sitter_cpp::LANGUAGE.into()))
        }
        "rs" => ("rust", Some(tree_sitter_rust::LANGUAGE.into())),
        "py" | "pyi" => ("python", Some(tree_sitter_python::LANGUAGE.into())),
        "js" | "mjs" | "cjs" | "jsx" => {
            ("javascript", Some(tree_sitter_javascript::LANGUAGE.into()))
        }
        "ts" | "mts" | "cts" => (
            "typescript",
            Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        ),
        "tsx" => (
            "typescript",
            Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        ),
        "go" => ("go", Some(tree_sitter_go::LANGUAGE.into())),
        "java" => ("java", Some(tree_sitter_java::LANGUAGE.into())),
        "php" => ("php", Some(tree_sitter_php::LANGUAGE_PHP.into())),
        _ => ("text", None),
    }
}
fn text<'a>(node: Node, source: &'a str) -> &'a str {
    source.get(node.byte_range()).unwrap_or("")
}
fn definition(node: Node) -> bool {
    matches!(
        node.kind(),
        "function_definition"
            | "function_item"
            | "function_declaration"
            | "method_definition"
            | "method_declaration"
            | "method_signature"
            | "constructor_declaration"
            | "class_definition"
            | "class_declaration"
            | "struct_item"
            | "struct_specifier"
            | "enum_item"
            | "enum_specifier"
            | "interface_declaration"
            | "type_alias_declaration"
            | "trait_item"
            | "function_signature"
    ) || (node.kind() == "variable_declarator"
        && node
            .child_by_field_name("value")
            .is_some_and(|value| matches!(value.kind(), "arrow_function" | "function_expression")))
}
fn name_node(node: Node) -> Option<Node> {
    if let Some(name) = node.child_by_field_name("name") {
        return Some(name);
    }
    let mut declarator = node.child_by_field_name("declarator")?;
    for _ in 0..32 {
        if matches!(
            declarator.kind(),
            "identifier"
                | "field_identifier"
                | "type_identifier"
                | "qualified_identifier"
                | "destructor_name"
        ) {
            return Some(declarator);
        }
        declarator = declarator
            .child_by_field_name("declarator")
            .or_else(|| declarator.child_by_field_name("name"))?;
    }
    None
}
fn scopes(node: Node, source: &str) -> String {
    let mut names = Vec::new();
    let mut current = node.parent();
    while let Some(parent) = current {
        if definition(parent)
            || matches!(
                parent.kind(),
                "impl_item" | "namespace_definition" | "mod_item"
            )
        {
            let name = name_node(parent).or_else(|| parent.child_by_field_name("type"));
            if let Some(name) = name {
                names.push(text(name, source).to_owned());
            }
        }
        current = parent.parent();
    }
    names.reverse();
    names.join("::")
}
fn identifier(node: Node, source: &str) -> String {
    if matches!(
        node.kind(),
        "identifier" | "field_identifier" | "property_identifier" | "type_identifier" | "name"
    ) {
        return text(node, source).to_owned();
    }
    if let Some(name) = node
        .child_by_field_name("name")
        .or_else(|| node.child_by_field_name("field"))
        .or_else(|| node.child_by_field_name("attribute"))
    {
        return text(name, source).to_owned();
    }
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .last()
        .map(|child| identifier(child, source))
        .unwrap_or_default()
}
fn unquote(value: &str) -> String {
    value.trim().trim_matches(['\'', '"', '<', '>']).to_owned()
}
fn chunks(node: Option<Node>, start: usize, end: usize, source: &str) -> Vec<(usize, usize)> {
    if end - start <= 8192 {
        return vec![(start, end)];
    }
    let mut boundaries = vec![start];
    if let Some(body) = node.and_then(|value| value.child_by_field_name("body")) {
        let mut cursor = body.walk();
        boundaries.extend(
            body.named_children(&mut cursor)
                .map(|child| child.end_byte()),
        );
    }
    boundaries.push(end);
    boundaries.sort();
    boundaries.dedup();
    let mut result = Vec::new();
    let mut from = start;
    for boundary in boundaries {
        if boundary - from <= 8192 {
            continue;
        }
        let prior = source[from..boundary]
            .rfind('\n')
            .map(|offset| from + offset + 1)
            .filter(|offset| *offset > from && *offset - from <= 8192);
        if let Some(to) = prior {
            result.push((from, to));
            from = to;
        }
        while boundary - from > 8192 {
            let mut to = from + 8192;
            while !source.is_char_boundary(to) {
                to -= 1;
            }
            if let Some(offset) = source[from..to].rfind('\n').filter(|offset| *offset > 0) {
                to = from + offset + 1;
            }
            result.push((from, to));
            from = to;
        }
    }
    if from < end {
        result.push((from, end));
    }
    result
}
pub fn parse(path: &str, source: &str, file_hash: &str) -> Result<FileRecord, String> {
    let (language_name, grammar) = language(path);
    let mut record = FileRecord {
        path: path.into(),
        hash: file_hash.into(),
        language: language_name.into(),
        documents: Vec::new(),
        calls: Vec::new(),
        imports: Vec::new(),
        bindings: Vec::new(),
        diagnostics: Vec::new(),
    };
    let mut parser = Parser::new();
    let tree = if let Some(grammar) = grammar {
        parser
            .set_language(&grammar)
            .map_err(|error| error.to_string())?;
        Some(parser.parse(source, None).ok_or("Parser cancelled")?)
    } else {
        None
    };
    if tree
        .as_ref()
        .is_some_and(|tree| tree.root_node().has_error())
    {
        record
            .diagnostics
            .push("Tree-sitter error nodes: extraction is partial".into());
    }
    let newlines: Vec<_> = source
        .bytes()
        .enumerate()
        .filter_map(|(index, byte)| (byte == b'\n').then_some(index))
        .collect();
    let line_for = |offset: usize| newlines.partition_point(|index| *index < offset) + 1;
    let mut definitions = BTreeMap::new();
    let mut stack: Vec<Node> = tree
        .as_ref()
        .map(|tree| vec![tree.root_node()])
        .unwrap_or_default();
    while let Some(node) = stack.pop() {
        let mut cursor = node.walk();
        stack.extend(
            node.named_children(&mut cursor)
                .collect::<Vec<_>>()
                .into_iter()
                .rev(),
        );
        if !definition(node) {
            continue;
        }
        let Some(name_node) = name_node(node) else {
            continue;
        };
        let name = text(name_node, source).to_owned();
        let scope = scopes(node, source);
        let qualified = if scope.is_empty() {
            name.clone()
        } else {
            format!("{scope}::{name}")
        };
        let body = node.child_by_field_name("body");
        let signature_end = body
            .map(|body| body.start_byte())
            .unwrap_or(node.end_byte())
            .min(node.start_byte() + 1024);
        let mut signature_end = signature_end;
        while !source.is_char_boundary(signature_end) {
            signature_end -= 1;
        }
        let signature = source[node.start_byte()..signature_end].trim().to_owned();
        let primary = hash(format!("{path}\0{qualified}\0{signature}").as_bytes());
        definitions.insert(node.start_byte(), primary.clone());
        let container = matches!(
            node.kind(),
            "class_definition"
                | "class_declaration"
                | "struct_item"
                | "struct_specifier"
                | "interface_declaration"
                | "trait_item"
        );
        let end = if container && body.is_some() {
            signature_end
        } else {
            node.end_byte()
        };
        for (part, (start, end)) in chunks(Some(node), node.start_byte(), end, source)
            .into_iter()
            .enumerate()
        {
            let content = source[start..end].to_owned();
            record.documents.push(Document {
                id: if part == 0 {
                    primary.clone()
                } else {
                    hash(format!("{primary}\0{}", hash(content.as_bytes())).as_bytes())
                },
                path: path.into(),
                name: name.clone(),
                qualified_name: qualified.clone(),
                scope: scope.clone(),
                kind: node.kind().into(),
                language: language_name.into(),
                start_line: line_for(start),
                end_line: line_for(end.saturating_sub(1)),
                start_byte: start,
                end_byte: end,
                signature: signature.clone(),
                parent_id: if part == 0 {
                    None
                } else {
                    Some(primary.clone())
                },
                content_hash: hash(content.as_bytes()),
                length: terms(&content).len(),
                content,
                exported: !signature.starts_with("static "),
            });
        }
    }
    stack = tree
        .as_ref()
        .map(|tree| vec![tree.root_node()])
        .unwrap_or_default();
    while let Some(node) = stack.pop() {
        let mut cursor = node.walk();
        stack.extend(
            node.named_children(&mut cursor)
                .collect::<Vec<_>>()
                .into_iter()
                .rev(),
        );
        if matches!(
            node.kind(),
            "call_expression"
                | "call"
                | "method_invocation"
                | "function_call_expression"
                | "member_call_expression"
        ) {
            let function = node
                .child_by_field_name("function")
                .or_else(|| node.child_by_field_name("name"));
            let Some(function) = function else { continue };
            let mut parent = node.parent();
            let mut origin = None;
            while let Some(node) = parent {
                if let Some(id) = definitions.get(&node.start_byte()) {
                    origin = Some(id.clone());
                    break;
                }
                parent = node.parent();
            }
            if let Some(origin) = origin {
                record.calls.push(Call {
                    source: origin,
                    path: path.into(),
                    name: identifier(function, source),
                    expression: node
                        .child_by_field_name("object")
                        .map(|object| {
                            format!("{}.{}", text(object, source), text(function, source))
                        })
                        .unwrap_or_else(|| text(function, source).into()),
                    line: node.start_position().row + 1,
                    byte: node.start_byte(),
                    scope: scopes(node, source),
                    target: None,
                    candidates: Vec::new(),
                    evidence: "unresolved".into(),
                });
            }
        }
        if node.kind() == "import_statement" && matches!(language_name, "typescript" | "javascript")
        {
            if let Some(module) = node.child_by_field_name("source") {
                let mut import_stack = vec![node];
                while let Some(child) = import_stack.pop() {
                    let mut cursor = child.walk();
                    import_stack.extend(child.named_children(&mut cursor));
                    if child.kind() == "import_specifier" {
                        if let Some(name) = child.child_by_field_name("name") {
                            let alias = child.child_by_field_name("alias").unwrap_or(name);
                            record.imports.push(Import {
                                module: unquote(text(module, source)),
                                name: text(name, source).into(),
                                alias: text(alias, source).into(),
                            });
                        }
                    }
                }
            }
        }
        if node.kind() == "preproc_include" {
            if let Some(include) = node.child_by_field_name("path") {
                record.imports.push(Import {
                    module: unquote(text(include, source)),
                    name: "*".into(),
                    alias: "*".into(),
                });
            }
        }
        if node.kind() == "use_declaration" {
            let raw = text(node, source)
                .trim()
                .trim_start_matches("pub ")
                .trim_start_matches("use ")
                .trim_end_matches(';');
            if !raw.contains(['{', '*']) {
                let parts: Vec<_> = raw.split(" as ").collect();
                let module = parts[0];
                let name = module.rsplit("::").next().unwrap_or("");
                record.imports.push(Import {
                    module: module.into(),
                    name: name.into(),
                    alias: parts.get(1).copied().unwrap_or(name).into(),
                });
            }
        }
        if matches!(
            node.kind(),
            "let_declaration"
                | "variable_declarator"
                | "parameter"
                | "default_parameter"
                | "typed_parameter"
                | "parameter_declaration"
                | "required_parameter"
                | "optional_parameter"
                | "formal_parameter"
                | "simple_parameter"
        ) && !definition(node)
        {
            if let Some(name) = node
                .child_by_field_name("name")
                .or_else(|| node.child_by_field_name("pattern"))
                .or_else(|| {
                    node.child_by_field_name("declarator")
                        .and_then(|declarator| {
                            let mut nodes = vec![declarator];
                            while let Some(value) = nodes.pop() {
                                if value.kind() == "identifier" {
                                    return Some(value);
                                }
                                let mut cursor = value.walk();
                                nodes.extend(
                                    value
                                        .named_children(&mut cursor)
                                        .collect::<Vec<_>>()
                                        .into_iter()
                                        .rev(),
                                );
                            }
                            None
                        })
                })
            {
                if matches!(name.kind(), "identifier" | "name") {
                    let mut parent = node.parent();
                    let mut end = source.len();
                    while let Some(value) = parent {
                        if matches!(value.kind(), "block" | "statement_block" | "function_body") {
                            end = value.end_byte();
                            break;
                        }
                        parent = value.parent();
                    }
                    record.bindings.push(Binding {
                        name: text(name, source).into(),
                        scope: scopes(node, source),
                        byte: node.start_byte(),
                        end,
                    });
                }
            }
        }
    }
    // Preserve non-symbol source, including imports, constants, comments and unsupported languages.
    let mut covered: Vec<_> = record
        .documents
        .iter()
        .map(|doc| (doc.start_byte, doc.end_byte))
        .collect();
    covered.sort();
    let mut gaps = Vec::new();
    let mut end = 0;
    for (start, to) in covered {
        if start > end {
            gaps.push((end, start));
        }
        end = end.max(to);
    }
    if end < source.len() {
        gaps.push((end, source.len()));
    }
    for (start, end) in gaps {
        for (start, end) in chunks(None, start, end, source) {
            let content = &source[start..end];
            if content.trim().is_empty() {
                continue;
            }
            let content_hash = hash(content.as_bytes());
            record.documents.push(Document {
                id: hash(format!("{path}\0text\0{content_hash}").as_bytes()),
                path: path.into(),
                name: path.into(),
                qualified_name: path.into(),
                scope: String::new(),
                kind: "text".into(),
                language: language_name.into(),
                start_line: line_for(start),
                end_line: line_for(end.saturating_sub(1)),
                start_byte: start,
                end_byte: end,
                signature: String::new(),
                parent_id: None,
                content_hash,
                length: terms(content).len(),
                content: content.into(),
                exported: false,
            });
        }
    }
    record.documents.sort_by(|a, b| a.id.cmp(&b.id));
    record.calls.sort_by_key(|call| call.byte);
    Ok(record)
}
