#include "auth.hpp"

namespace golden {

bool validate_format(const char *token) {
  return token != nullptr && token[0] != '\0';
}

bool JwtAuth::verify(const char *token) const {
  return validate_format(token);
}

} // namespace golden
