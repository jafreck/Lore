import 'package:golden_dart/auth.dart';

bool handleRequest(JwtAuth auth, String token) {
  return auth.verify(token);
}

bool run(String token) {
  final auth = JwtAuth();
  return handleRequest(auth, token);
}
