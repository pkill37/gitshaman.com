use std::cell::RefCell;
thread_local! {static OUTPUT:RefCell<Vec<u8>>=const{RefCell::new(Vec::new())};}
#[no_mangle]
pub extern "C" fn allocate(size: usize) -> *mut u8 {
    let mut buffer = vec![0u8; size].into_boxed_slice();
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}
#[no_mangle]
pub unsafe extern "C" fn release(pointer: *mut u8, size: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
        pointer, size,
    )));
}
fn save(result: Result<serde_json::Value, String>) {
    let output = match result {
        Ok(value) => value,
        Err(error) => serde_json::json!({"error":error}),
    };
    OUTPUT.with(|buffer| *buffer.borrow_mut() = serde_json::to_vec(&output).unwrap());
}
#[no_mangle]
pub unsafe extern "C" fn rank_json(pointer: *const u8, size: usize) {
    let bytes = std::slice::from_raw_parts(pointer, size);
    save(
        serde_json::from_slice(bytes)
            .map_err(|error| error.to_string())
            .and_then(|input| {
                serde_json::to_value(crate::retrieval::rank(input))
                    .map_err(|error| error.to_string())
            }),
    );
}
#[no_mangle]
pub unsafe extern "C" fn decode_postings(pointer: *const u8, size: usize) {
    save(
        crate::blocks::decode_postings(std::slice::from_raw_parts(pointer, size))
            .and_then(|input| serde_json::to_value(input).map_err(|error| error.to_string())),
    );
}
#[no_mangle]
pub extern "C" fn output_pointer() -> *const u8 {
    OUTPUT.with(|buffer| buffer.borrow().as_ptr())
}
#[no_mangle]
pub extern "C" fn output_length() -> usize {
    OUTPUT.with(|buffer| buffer.borrow().len())
}

#[no_mangle]
pub unsafe extern "C" fn query_terms(pointer: *const u8, size: usize) {
    save(
        serde_json::from_slice(std::slice::from_raw_parts(pointer, size))
            .map_err(|error| error.to_string())
            .and_then(|input| {
                serde_json::to_value(crate::retrieval::query_terms(&input))
                    .map_err(|error| error.to_string())
            }),
    );
}

#[no_mangle]
pub unsafe extern "C" fn candidate_ids(pointer: *const u8, size: usize) {
    save(
        serde_json::from_slice(std::slice::from_raw_parts(pointer, size))
            .map_err(|error| error.to_string())
            .and_then(|input| {
                serde_json::to_value(crate::retrieval::candidate_ids(&input))
                    .map_err(|error| error.to_string())
            }),
    );
}

#[no_mangle]
pub unsafe extern "C" fn entity_graph(pointer: *const u8, size: usize) {
    save(
        serde_json::from_slice::<crate::retrieval::RankInput>(std::slice::from_raw_parts(
            pointer, size,
        ))
        .map_err(|error| error.to_string())
        .map(|input| {
            crate::entities::select(
                &input.request,
                &input.documents,
                &input.edges,
                input.document_count,
            )
        }),
    );
}
