abstract class AuthProvider {
  bool verify(String token);
}

class JwtAuth implements AuthProvider {
  @override
  bool verify(String token) {
    return _validateFormat(token);
  }
}

bool _validateFormat(String token) {
  return token.isNotEmpty;
}
