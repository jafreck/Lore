package Auth is
   type Token_Status is (Invalid, Valid);

   type Auth_Config is record
      Min_Length : Positive;
      Strict     : Boolean;
   end record;

   --  Verify that a bearer token is valid under the given configuration.
   function Verify (Token : String; Config : Auth_Config) return Boolean;
private
   Internal_Salt : constant Natural := 42;
end Auth;
