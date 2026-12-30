<?php

namespace Golden\Php;

class Main {
  public static function handleRequest(string $token): bool {
    return JwtAuth::verify($token);
  }

  public static function run(string $token): bool {
    return self::handleRequest($token);
  }
}
