---
name: map
description: Show places and routes on a map in the AgentDeck client. Use whenever the answer involves locations, addresses, points of interest, trips, routes or tracks that are easier to grasp on a map (地图 / 路线 / 标记 / 导航 / 途径点); answer with an `agentdeck-map` fenced block holding markers and routes, instead of map links, image files, HTML files or other map tools.
---

# AgentDeck maps

The AgentDeck client renders a fenced code block with the `agentdeck-map` language as a map card, in place, inside your reply. Tapping the card opens a full-screen map where markers show their name and description, and routes follow real roads.

````markdown
```agentdeck-map
{
  "title": "外滩步行",
  "region": "上海",
  "markers": [
    { "name": "和平饭店", "query": "上海市黄浦区和平饭店", "description": "起点" },
    { "name": "豫园", "query": "上海市黄浦区豫园" }
  ],
  "routes": [
    { "name": "步行路线", "mode": "walking", "stops": ["上海市黄浦区和平饭店", "上海市黄浦区豫园"] }
  ]
}
```
````

## Format

- The body is one strict JSON object: no comments, trailing commas or JavaScript.
- `region` (optional, recommended): city or area name (e.g. `"上海"`, `"San Francisco"`) to disambiguate place searches.
- `markers` (optional): points with a short `name` shown as the label, an optional `description` shown when tapped, and either:
  - `query` (preferred): full place name or street address resolved by Apple Maps;
  - `coordinates` (optional): `[longitude, latitude]` in WGS 84 (GeoJSON order: longitude first; never GCJ-02 or BD-09). Only include when you have exact coordinates from a tool or file.
- `routes` (optional): paths with an optional `name`, optional `mode` (`"walking"`, `"driving"`, or `"transit"`), and either:
  - `stops` (preferred): at least two place names or `[lng, lat]` coordinates routed along real roads;
  - `track` (for exact tracks such as GPX): at least two `[lng, lat]` WGS 84 points drawn as a polyline.
- `title` (optional): shown on the card; otherwise the first marker's name is used.
- At least one marker or route is required. The map fits all of them automatically, so do not specify center or zoom.

## Rules

- Prefer `region` + `query` / `stops` over guessed coordinates; never invent coordinates or places. Keep `track` to at most a few hundred points; simplify long tracks.
- Write the block directly in your reply; do not create files or call tools to draw the map.
- Do not repeat every place or coordinate as a list or table; add at most a sentence or two of context.
