package com.example.golden;

public class JwtAuth implements AuthProvider {
  @Override
  public boolean verify(String token) {
    return validateFormat(token);
  }

  private boolean validateFormat(String token) {
    return token != null && !token.isEmpty();
  }
}
