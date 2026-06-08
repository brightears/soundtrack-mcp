# Soundtrack Your Brand - API Reference

## Endpoint
`https://api.soundtrackyourbrand.com/v2` (GraphQL)

## Authentication
Basic Auth: `Authorization: Basic <base64_token>`

## Entity Hierarchy
Account > Location > SoundZone > Device

## Queries

### Introspection (me)
```graphql
query {
  me {
    ...on PublicAPIClient {
      accounts(first: 50) {
        edges {
          node {
            id
            businessName
            locations(first: 50) {
              edges {
                node {
                  id
                  name
                  soundZones(first: 50) {
                    edges {
                      node {
                        id
                        name
                        isPaired
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
```

### Now Playing
```graphql
query NowPlaying($soundZone: ID!) {
  nowPlaying(soundZone: $soundZone) {
    track {
      name
      artists { name }
      album {
        name
        image { url width height }
      }
    }
  }
}
```

### Sound Zone Details
```graphql
query SoundZone($id: ID!) {
  soundZone(id: $id) {
    id
    name
    isPaired
    device { id }
  }
}
```

## Mutations

### Set Volume
```graphql
mutation SetVolume($soundZone: ID!, $volume: Int!) {
  setVolume(input: { soundZone: $soundZone, volume: $volume }) {
    volume
  }
}
```

### Skip Track
```graphql
mutation SkipTrack($soundZone: ID!) {
  skipTrack(input: { soundZone: $soundZone }) {
    # returns next track info
  }
}
```

### Play / Pause
```graphql
mutation Play($soundZone: ID!) {
  play(input: { soundZone: $soundZone }) { ... }
}

mutation Pause($soundZone: ID!) {
  pause(input: { soundZone: $soundZone }) { ... }
}
```

## Subscriptions (WebSocket)
```graphql
subscription NowPlayingUpdate($soundZone: ID!) {
  nowPlayingUpdate(input: { soundZone: $soundZone }) {
    nowPlaying {
      track {
        name
        artists { name }
      }
    }
  }
}
```

## Rate Limits
- Starting tokens: 3600
- Recovery: 50 tokens/second
- Check headers: `x-ratelimiting-cost`, `x-ratelimiting-tokens-available`

## Pagination (Relay)
Uses `first`, `after` params with `edges { node }` and `pageInfo { hasNextPage, endCursor }` pattern.

## Verified mutation/input shapes (from schema introspection)

These are the exact shapes the MCP relies on. Confirmed against the live schema.

### Playlist editing
- `createManualPlaylist(input: CreateManualPlaylistInput{ ownerId:ID!, name:String!, description, shortDescription, playbackMode, trackIds:[ID!] })`
- `updateManualPlaylist(input: UpdateManualPlaylistInfoInput{ id:ID!, name, description, shortDescription, playbackMode })` — metadata only.
- `spliceManualPlaylist(input: SplicePlaylistInput{ id:ID!, snapshot:String, start:Int!, length:Int!, trackIds:[ID!]! })` — the **only** way to add/remove/reorder tracks in an existing playlist.
  - `snapshot` comes from `playlist(id){ snapshot }` and **stales after every splice** — re-read before each call.
  - Append: `start = currentLength, length = 0, trackIds = [...]`. Remove range: `length > 0, trackIds = []`. Insert at index: `start = i, length = 0`.
  - Cap inserts at **100 track IDs** per call.

### Music discovery (queries)
- `artist(id: ID!){ name tracks(first, after){ pageInfo edges{ node{ id name version durationMs artists{name} album{title} } } } }`
- `album(id: ID!){ title tracks(first){ edges{ node{ id name artists{name} } } } }`  — Album has both `title` and `name`.
- `playlist(id: ID!){ snapshot tracks(first, after){ pageInfo edges{ node{ id name artists{name} } } } }`
- `search(query, type: artist|track|album|playlist, first, market)` — `market` (e.g. `TH`) optionally regionalises results.

### Schedules
- `createSchedule(input: CreateScheduleInput{ ownerId:ID!, name:String!, description, presentAs:"schedule", slots:[SlotInput!]! })`
- `SlotInput{ rrule:String! (one BYDAY each), start:String! (HHMMSS), duration:Int! (ms), playlistIds:[ID!]! }`

### Library
- `addToMusicLibrary(input: AddToMusicLibraryInput{ parent:ID!, source:ID! }){ __typename }`
- `removeFromMusicLibrary(input: RemoveFromMusicLibraryInput{ parent:ID!, source:ID! }){ __typename }`

### Playback / zones
- `soundZoneQueueTracks(input:{ soundZone:ID!, tracks:[ID!]!, immediate:Boolean, clearQueuedTracks:Boolean })`
- `blockTrack(input:{ parent:ID!, source:ID!, reasons:[Reason!]! })` / `unblockTrack(input:{ parent:ID!, source:ID! })`. Reason enum: `bad_context, dislike, explicit, other, playback`.
- `soundZoneAssignSource(input:{ soundZones:[ID!]!, source:ID! })`
- `soundZoneUpdateSettings(input:{ soundZones:[ID!]!, settings: SoundZoneSettingsInput{ staffControl, volumeControl, crossfade, defaultVolume, ... } })`

### Account / location / zone lifecycle
- `accountRegister(input: AccountRegisterInput{ businessName!, businessType!, country:IsoCountry!, plan:Plan!, billingCycle:BillingCycle!, userId, acceptLegalTerms!, physicalAddress? })` — address optional.
- `locationCreate(input: LocationCreateInput{ account:ID!, name:String!, country, soundZoneName, physicalAddress? })` — address optional.
- `soundZoneCreate(input:{ location:ID!, name:String! })`
- `accountAddUser(input:{ accountId:ID!, email:String!, role:Role!, contact:Boolean! })`, `accountRemoveUser(input:{ accountId:ID!, userId:ID! })`, `accountUpdateUserRoles(input:{ accountId:ID!, userId:ID!, role:Role!, contact:Boolean! })`. Role enum: `ADMIN, OWNER, USER, FINANCE, CONTACT`.
- `accountUpdate(input:{ id:ID!, settings: AccountSettingsInput{ restrictEditMusic, restrictBlockTracks, restrictDiscoverMusic, restrictUnpairingFromPairedDevices, filterExplicit } })`
- `AddressCreateInput{ addressLine1:String!, city:String!, country:IsoCountry!, addressLine2, postalCode, state }` — only addressLine1+city+country required.

### Billing (handle with care)
- `subscriptionCancel(input:{ soundZoneId:ID!, reactivateAt? })` — operator-only here.
- `subscriptionActivate(input:{ soundZoneId:ID! })` — **NEVER exposed** by this MCP (the only billing trigger; human-only in the dashboard).
