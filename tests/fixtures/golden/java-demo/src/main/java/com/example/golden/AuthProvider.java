package com.example.golden;

public interface AuthProvider {
  boolean verify(String token);
}
