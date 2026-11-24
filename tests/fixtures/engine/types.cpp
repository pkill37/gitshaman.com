namespace auth {
int validate_token(int token) { return token != 0; }
int authenticate(int token) { return validate_token(token); }
}
int other(int token) { return auth::validate_token(token); }
