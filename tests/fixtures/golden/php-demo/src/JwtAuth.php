<?php

namespace Golden\Php;

class JwtAuth implements AuthProvider {
  public static function verify(string $token): bool {
    return self::validateFormat($token);
  }

  private static function validateFormat(string $token): bool {
    return strlen($token) > 0;
  }
}
