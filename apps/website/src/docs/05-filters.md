---
title: Filters
group: Guides
description: Narrow searches by metadata such as price, stock, category or language.
---

A filter is a JSON object matched against each record's metadata. Only matching records are searched. Filters work the same in the SDK (on the device), in the REST API and in the console playground.

## Equality

```json
{ "category": "shoes", "in_stock": true }
```

Several fields are combined with AND. Nested fields use dots: `{"seller.country": "IN"}`.

## Operators

| Operator | Meaning | Example |
| --- | --- | --- |
| `$eq` / `$ne` | equal / not equal | `{"brand": {"$ne": "acme"}}` |
| `$gt` `$gte` `$lt` `$lte` | number or string comparison | `{"price": {"$gte": 50, "$lte": 100}}` |
| `$in` / `$nin` | value in / not in a list | `{"size": {"$in": ["M", "L"]}}` |
| `$exists` | field present or absent | `{"discount": {"$exists": true}}` |
| `$and` / `$or` | combine conditions | `{"$or": [{"sale": true}, {"price": {"$lt": 20}}]}` |
| `$not` | negate a condition | `{"$not": {"category": "gift-cards"}}` |

When the metadata value is a list, equality and `$in` match if any element matches: `{"tags": "vegan"}` matches `"tags": ["vegan", "gluten-free"]`.

`$ne`, `$nin` and `$exists: false` also match records that don't have the field at all.

## Tips

- Store the fields you filter on as **typed values**: numbers as numbers and booleans as `true`/`false`, not strings. CSV imports do this for you.
- When a filter matches only a few records, Quanta compares them all exactly instead of walking the index, so selective filters stay fast and never miss results.
