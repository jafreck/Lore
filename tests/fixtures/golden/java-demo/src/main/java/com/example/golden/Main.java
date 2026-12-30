package com.example.golden;

public class Main {
  public static boolean handleRequest(JwtAuth auth, String token) {
    return auth.verify(token);
  }

  public static boolean run(String token) {
    JwtAuth auth = new JwtAuth();
    return handleRequest(auth, token);
  }
}
