package body Auth is
   function Validate_Format (Token : String; Min_Len : Positive) return Boolean is
   begin
      return Token'Length >= Min_Len;
   end Validate_Format;

   function Verify (Token : String; Config : Auth_Config) return Boolean is
   begin
      if not Validate_Format (Token, Config.Min_Length) then
         return False;
      end if;
      return Config.Strict or else Token'Length > 0;
   end Verify;
end Auth;
