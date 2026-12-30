-define(MIN_TOKEN_LEN, 4).

-record(auth_config, {
    min_length = ?MIN_TOKEN_LEN :: pos_integer(),
    strict = true :: boolean()
}).
