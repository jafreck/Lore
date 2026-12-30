#include "auth.h"

int handle_request(const char *token) {
  return verify_token(token);
}

int run(const char *token) {
  return handle_request(token);
}
