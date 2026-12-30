class JwtAuth
  def self.verify(token)
    parts = token.split(".")
    parts.each do |part|
      return false if part.empty?
    end
    validate_format(token)
  end

  def self.validate_format(token)
    !token.empty?
  end
end
