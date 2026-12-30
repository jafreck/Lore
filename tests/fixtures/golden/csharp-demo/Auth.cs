namespace GoldenCSharp;

public interface IAuthProvider {
  bool Verify(string token);
}

public class JwtAuth : IAuthProvider {
  public bool Verify(string token) {
    return ValidateFormat(token);
  }

  private static bool ValidateFormat(string token) {
    return token.Length > 0;
  }
}
