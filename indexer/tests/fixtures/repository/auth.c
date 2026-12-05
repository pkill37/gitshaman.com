// Auth entry point: distinguish a direct call from a function pointer.
static int validate_token(int token) { return token > 0; }
int authenticate(int token) { return validate_token(token); }
int dispatch(int (*validate_token)(int), int token) { return validate_token(token); }
