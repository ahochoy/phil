-- OpenRouter's model prices (src/model/prices.ts): one row holding the parsed list as JSON
-- ({model: {in, out, cacheRead, cacheWrite}}, USD per token) and when it was fetched.
CREATE TABLE price_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  prices TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
