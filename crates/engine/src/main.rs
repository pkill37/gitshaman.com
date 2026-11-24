use gitshaman_engine::{
    index::{self, Reader},
    model::{EXTRACTOR, FORMAT},
    retrieval::{self, Query},
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead, Write},
    path::Path,
};
fn handle(
    input: Value,
    readers: &mut std::collections::BTreeMap<String, Reader>,
) -> Result<Value, String> {
    let op = input["op"].as_str().unwrap_or("query");
    if op == "version" {
        return Ok(json!({"version":FORMAT,"extractor":EXTRACTOR}));
    }
    if op == "build" {
        let request =
            serde_json::from_value(input["request"].clone()).map_err(|error| error.to_string())?;
        return serde_json::to_value(index::build(request)?).map_err(|error| error.to_string());
    }
    if op == "rank" {
        let request =
            serde_json::from_value(input["request"].clone()).map_err(|error| error.to_string())?;
        return serde_json::to_value(retrieval::rank(request)).map_err(|error| error.to_string());
    }
    if op == "parse" {
        let request = &input["request"];
        let path = request["path"].as_str().ok_or("Expected source path")?;
        let source = request["content"].as_str().ok_or("Expected source text")?;
        let record = gitshaman_engine::parser::parse(
            path,
            source,
            &gitshaman_engine::model::hash(source.as_bytes()),
        )?;
        return serde_json::to_value(record).map_err(|error| error.to_string());
    }
    if op == "vectors" {
        let request = &input["request"];
        return gitshaman_engine::vectors::build(
            Path::new(request["input"].as_str().ok_or("Expected vector input")?),
            Path::new(request["output"].as_str().ok_or("Expected vector output")?),
            request["dimension"].as_u64().ok_or("Expected dimension")? as usize,
            request["count"].as_u64().ok_or("Expected vector count")? as usize,
        );
    }
    let directory = input["directory"]
        .as_str()
        .ok_or("Index directory is required")?;
    if !readers.contains_key(directory) {
        if readers.len() >= 2 {
            readers.clear();
        }
        readers.insert(directory.into(), Reader::open(Path::new(directory))?);
    }
    let request: Query =
        serde_json::from_value(input["request"].clone()).map_err(|error| error.to_string())?;
    readers.get_mut(directory).unwrap().query(request)
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    if args.get(1).is_some_and(|arg| arg == "--version") {
        println!("{}", json!({"version":FORMAT,"extractor":EXTRACTOR}));
        return;
    }
    if args.get(1).is_some_and(|arg| arg == "build") {
        let result = (|| -> Result<Value, String> {
            let path = args.get(2).ok_or("Expected build request file")?;
            let input = fs::read(path).map_err(|error| error.to_string())?;
            let request = serde_json::from_slice(&input).map_err(|error| error.to_string())?;
            serde_json::to_value(index::build(request)?).map_err(|error| error.to_string())
        })();
        match result {
            Ok(value) => println!("{value}"),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    let mut readers = std::collections::BTreeMap::new();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let result = line.map_err(|error| error.to_string()).and_then(|line| {
            serde_json::from_str::<Value>(&line).map_err(|error| error.to_string())
        });
        let id = result
            .as_ref()
            .ok()
            .and_then(|input| input.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        let result = result.and_then(|input| handle(input, &mut readers));
        let response = match result {
            Ok(value) => json!({"id":id,"result":value}),
            Err(error) => json!({"id":id,"error":error}),
        };
        if writeln!(out, "{response}")
            .and_then(|_| out.flush())
            .is_err()
        {
            break;
        }
    }
}
