namespace GoldenCSharp;

public static class Entry {
  public static bool HandleRequest(JwtAuth auth, string token) {
    return auth.Verify(token);
  }

  public static bool Run(string token) {
    var auth = new JwtAuth();
    return HandleRequest(auth, token);
  }
}
