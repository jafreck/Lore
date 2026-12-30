<?php

namespace Golden\Php;

interface AuthProvider {
  public static function verify(string $token): bool;
}
