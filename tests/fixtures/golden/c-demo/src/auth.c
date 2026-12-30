#include "auth.h"

static int internal_len(const char *token) {
  int n = 0;
  while (token && token[n] != '\0') {
    n++;
  }
  return n;
}

/* café — résumé */ int validate_format(const char *token) {
  return internal_len(token) > 0;
}

int verify_token(const char *token) {
  return validate_format(token);
}
