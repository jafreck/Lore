#include "auth.hpp"

namespace golden {

bool handle_request(const JwtAuth &auth, const char *token) {
  return auth.verify(token);
}

bool run(const char *token) {
  JwtAuth auth;
  return handle_request(auth, token);
}

} // namespace golden
