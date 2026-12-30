#pragma once

namespace golden {

class AuthProvider {
public:
  virtual ~AuthProvider() = default;
  virtual bool verify(const char *token) const = 0;
};

class JwtAuth : public AuthProvider {
public:
  bool verify(const char *token) const override;
};

bool validate_format(const char *token);

} // namespace golden
