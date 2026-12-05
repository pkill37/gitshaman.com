fn validate_token(token: &str) -> bool { !token.is_empty() }
pub fn authenticate(token: &str) -> bool { validate_token(token) }
pub fn dispatch() -> bool {
    let validate_token = || false;
    validate_token()
}
