CREATE TRIGGER IF NOT EXISTS symbols_ai AFTER INSERT ON symbols BEGIN
  INSERT INTO symbols_fts(rowid, name, qualified_name, tokens, signature, documentation)
  VALUES (new.rowid, new.name, new.qualified_name, new.tokens, new.signature, new.documentation);
END;

CREATE TRIGGER IF NOT EXISTS symbols_ad AFTER DELETE ON symbols BEGIN
  INSERT INTO symbols_fts(symbols_fts, rowid, name, qualified_name, tokens, signature, documentation)
  VALUES ('delete', old.rowid, old.name, old.qualified_name, old.tokens, old.signature, old.documentation);
END;

CREATE TRIGGER IF NOT EXISTS symbols_au AFTER UPDATE ON symbols BEGIN
  INSERT INTO symbols_fts(symbols_fts, rowid, name, qualified_name, tokens, signature, documentation)
  VALUES ('delete', old.rowid, old.name, old.qualified_name, old.tokens, old.signature, old.documentation);
  INSERT INTO symbols_fts(rowid, name, qualified_name, tokens, signature, documentation)
  VALUES (new.rowid, new.name, new.qualified_name, new.tokens, new.signature, new.documentation);
END;
