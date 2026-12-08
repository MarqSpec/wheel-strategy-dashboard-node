/** The ScanFilter JSON Schema, byte for byte the wheel's `scan-filter.v1.schema.json`. */
export const scanFilterSchema = `{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:wheel-strategy-dashboard:scan-filter:v1",
  "title": "ScanFilter",
  "description": "The one document a scan is asked with (D-7, FR-6). A ticker is listed only when one put strike satisfies 100 x strike <= cash (D-4); the share-price range and the entry-rule overrides narrow it further. Read by the API's ScanFilterDocument, which refuses anything this schema refuses.",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "cash"],
  "properties": {
    "version": {
      "description": "The document version. Only 1 is read.",
      "const": 1
    },
    "cash": {
      "description": "The cash available to secure one put, in dollars.",
      "type": "number",
      "exclusiveMinimum": 0
    },
    "minSharePrice": {
      "description": "The lowest share price listed, inclusive. Omitted or null: no minimum.",
      "type": ["number", "null"],
      "minimum": 0
    },
    "maxSharePrice": {
      "description": "The highest share price listed, inclusive; not below minSharePrice. Omitted or null: no maximum.",
      "type": ["number", "null"],
      "exclusiveMinimum": 0
    },
    "ruleSetId": {
      "description": "The saved rule set whose entry rules apply. Omitted or null: the default rule set.",
      "type": ["integer", "null"],
      "minimum": 1
    },
    "entry": {
      "description": "Entry rules that replace the rule set's own for this scan; each one omitted or null keeps the rule set's. The merged rules must be consistent, which is checked once the rule set is known.",
      "type": ["object", "null"],
      "additionalProperties": false,
      "properties": {
        "minDaysToExpiry": { "description": "Fewest days to expiry.", "type": ["integer", "null"], "minimum": 0 },
        "maxDaysToExpiry": { "description": "Most days to expiry; not below minDaysToExpiry.", "type": ["integer", "null"], "minimum": 0 },
        "minDelta": { "description": "Lowest absolute put delta.", "type": ["number", "null"], "exclusiveMinimum": 0, "maximum": 1 },
        "maxDelta": { "description": "Highest absolute put delta; not below minDelta.", "type": ["number", "null"], "exclusiveMinimum": 0, "maximum": 1 },
        "minOpenInterest": { "description": "Least open interest, in contracts.", "type": ["integer", "null"], "minimum": 0 },
        "maxSpreadPercent": { "description": "Widest bid-ask spread as a percentage of mid (10 is 10%).", "type": ["number", "null"], "minimum": 0 }
      }
    }
  }
}
`;
