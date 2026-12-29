const DEFAULT_SEED = 'shadow-docs-v1'

const PEOPLE = [
  ['Mira Chen', 'planner'],
  ['Nolan Park', 'operator'],
  ['Sora Lin', 'producer'],
  ['Avery Stone', 'organizer'],
  ['Iris Vale', 'researcher'],
  ['Theo Morgan', 'editor'],
  ['Lena Ortiz', 'designer'],
  ['Kai Rivers', 'coordinator'],
  ['Rina Zhou', 'maker'],
  ['Jon Bell', 'host'],
]

const AGENT_PROFILES = [
  ['Atlas Planner', 'atlas-planner', 'Turns scattered plans into clear next steps.'],
  ['Kite Builder', 'kite-builder', 'Creates boards, checklists, and Space App actions.'],
  ['Moss Coordinator', 'moss-coordinator', 'Keeps handoffs, reminders, and files organized.'],
  ['Nova Analyst', 'nova-analyst', 'Reads shared context and writes concise summaries.'],
  ['Echo Mixer', 'echo-mixer', 'Prepares creative drafts, notes, and review queues.'],
  ['Pixel Curator', 'pixel-curator', 'Organizes visual references and creative assets.'],
]

const DOCS_SCREENSHOT_SCENARIOS = [
  {
    key: 'travel',
    label: 'Travel',
    name: 'Harbor Trip Planner',
    slug: 'harbor-trip',
    tagline: 'A weekend travel workspace for routes, bookings, maps, and shared decisions.',
    domain: 'weekend travel',
    accent: '#0ea5e9',
    channelNames: ['trip-plan', 'booking-desk'],
    files: [
      {
        name: 'Weekend itinerary.md',
        title: 'Weekend itinerary',
        body: ({ scenario, people }) => `# ${scenario.name}

## Plan

Keep the route, hotel options, train times, and food list in one workspace.

## People

- ${people[0].name}: final decisions
- ${people[1].name}: booking checks
- ${people[2].name}: local notes

## Today

- Compare the two harbor hotels.
- Pin the train and museum times.
- Ask Bot to summarize the latest booking changes.
`,
      },
      {
        name: 'Booking checklist.md',
        title: 'Booking checklist',
        body: () => `# Booking checklist

- Confirm refundable hotel room.
- Save train confirmation numbers.
- Add museum opening hours.
- Share the walking route before Friday.
`,
      },
      {
        name: 'Food map notes.md',
        title: 'Food map notes',
        body: ({ scenario }) => `# Food map notes

Theme: ${scenario.domain}

- Breakfast near the station.
- Seafood lunch around the harbor.
- Quiet cafe for the last afternoon.
`,
      },
    ],
    messages: [
      'I moved the latest train options and hotel shortlist onto the workspace so we can decide without opening five tabs.',
      'Bot can turn the pinned itinerary into a day-by-day checklist after we lock the ferry time.',
    ],
    view: {
      screenshot: 'docs-im-travel-home.png',
      capture: { kind: 'home' },
    },
  },
  {
    key: 'gaming',
    label: 'Gaming',
    name: 'Night Raid Room',
    slug: 'night-raid',
    tagline: 'A game community workspace for raid timing, voice prep, clips, and team notes.',
    domain: 'game night',
    accent: '#8b5cf6',
    channelNames: ['raid-lobby', 'clip-review'],
    files: [
      {
        name: 'Raid plan.md',
        title: 'Raid plan',
        body: ({ people }) => `# Raid plan

## Tonight

- ${people[0].name}: party lead
- ${people[1].name}: clip review
- ${people[2].name}: loot notes

Keep the party roster, strategy notes, and clip links visible on the workspace.
`,
      },
      {
        name: 'Build notes.md',
        title: 'Build notes',
        body: () => `# Build notes

- Mark the safe opening route.
- Save the two boss phase reminders.
- Review support loadouts before queue.
`,
      },
      {
        name: 'Clip queue.md',
        title: 'Clip queue',
        body: () => `# Clip queue

Clips to review after the match:

- Opening rotation
- Failed pull
- Final clear
`,
      },
    ],
    messages: [
      'Raid plan is pinned on the workspace. Keep the build notes beside chat while we queue.',
      'I added the clip queue so Bot can turn highlights into a recap after the session.',
    ],
    view: {
      screenshot: 'docs-im-gaming-channel.png',
      capture: { kind: 'channel' },
    },
  },
  {
    key: 'family',
    label: 'Family',
    name: 'Family Home Board',
    slug: 'family-board',
    tagline: 'A shared family workspace for chores, school papers, photos, and weekend plans.',
    domain: 'family planning',
    accent: '#22c55e',
    channelNames: ['home-board', 'weekend-plan'],
    files: [
      {
        name: 'Family week.md',
        title: 'Family week',
        body: ({ people }) => `# Family week

## This week

- ${people[0].name}: school forms
- ${people[1].name}: grocery list
- ${people[2].name}: weekend route

Use the workspace as a calm home board for the week.
`,
      },
      {
        name: 'Grocery list.md',
        title: 'Grocery list',
        body: () => `# Grocery list

- Vegetables
- Lunch boxes
- Breakfast fruit
- Picnic snacks
`,
      },
      {
        name: 'School forms.md',
        title: 'School forms',
        body: () => `# School forms

- Permission slip
- Club signup
- Library reminder
`,
      },
    ],
    messages: [
      'I put the grocery list and school forms on the workspace so the weekend plan stays visible.',
      'Bot can turn the family week note into reminders after we finish the checklist.',
    ],
    view: {
      screenshot: 'docs-im-family-file.png',
      capture: {
        kind: 'file',
        fileName: 'Family week.md',
      },
    },
  },
  {
    key: 'art',
    label: 'Art',
    name: 'Sketch Studio Desk',
    slug: 'sketch-studio',
    tagline: 'A visual studio workspace for references, drafts, app tools, and cloud rendering.',
    domain: 'drawing studio',
    accent: '#f97316',
    channelNames: ['studio-wall', 'review-table'],
    files: [
      {
        name: 'Sketch direction.md',
        title: 'Sketch direction',
        body: ({ people }) => `# Sketch direction

## Board

- ${people[0].name}: art direction
- ${people[1].name}: reference cleanup
- ${people[2].name}: review notes

Keep reference files, comments, and render tools on the same workspace.
`,
      },
      {
        name: 'Reference board.md',
        title: 'Reference board',
        body: () => `# Reference board

- Warm daylight
- Soft material edges
- Three-color accent palette
`,
      },
      {
        name: 'Review notes.md',
        title: 'Review notes',
        body: () => `# Review notes

- Make silhouette clearer.
- Keep the background quieter.
- Export two alternate crops.
`,
      },
    ],
    messages: [
      'The reference board is pinned. Keep it next to the cloud computer while the render tool warms up.',
      'Bot can collect review notes from the channel and turn them into the next sketch pass.',
    ],
    view: {
      screenshot: 'docs-im-art-cloud-computer.png',
      capture: {
        kind: 'builtin',
        builtinKey: 'cloud-computers',
      },
    },
  },
  {
    key: 'music',
    label: 'Music',
    name: 'Band Practice Desk',
    slug: 'band-practice',
    tagline: 'A music workspace for setlists, lyric notes, rehearsal tasks, and shared recordings.',
    domain: 'music rehearsal',
    accent: '#ec4899',
    channelNames: ['setlist', 'rehearsal'],
    files: [
      {
        name: 'Setlist.md',
        title: 'Setlist',
        body: ({ people }) => `# Setlist

## Practice order

- ${people[0].name}: rehearsal lead
- ${people[1].name}: recording notes
- ${people[2].name}: lyric changes

Keep setlist, lyrics, recordings, and rehearsal notes on one workspace.
`,
      },
      {
        name: 'Lyric notes.md',
        title: 'Lyric notes',
        body: () => `# Lyric notes

- Shorten the second bridge.
- Try softer backing vocals.
- Mark the ending cue.
`,
      },
      {
        name: 'Recording checklist.md',
        title: 'Recording checklist',
        body: () => `# Recording checklist

- Save rehearsal room take.
- Add phone memo backup.
- Share mix notes after practice.
`,
      },
    ],
    messages: [
      'Setlist and lyric notes are pinned. Bot can prepare the rehearsal recap when the take is uploaded.',
      'I kept the recording checklist visible so we do not lose the phone memo backup.',
    ],
    view: {
      screenshot: 'docs-im-music-channel.png',
      capture: { kind: 'channel' },
    },
  },
]

function fnv1a(input) {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function createRng(seed) {
  let state = fnv1a(seed) || 0xdecafbad
  return () => {
    state += 0x6d2b79f5
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function pick(rng, values) {
  return values[Math.floor(rng() * values.length) % values.length]
}

function shuffle(rng, values) {
  const next = [...values]
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(rng() * (index + 1))
    ;[next[index], next[swapIndex]] = [next[swapIndex], next[index]]
  }
  return next
}

function shortHash(seed) {
  return fnv1a(seed).toString(36).padStart(7, '0').slice(0, 7)
}

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

const WEBSITE_SCENARIO_ASSETS = {
  travel: {
    workspacePhoto: 'animal-orchestra/photos/travel-planning.png',
    banner: 'home-sections/space-earth-horizon-2.png',
    serverIcon: 'animal-orchestra/server-icons/travel-map.png',
    appIcon: 'animal-orchestra/app-icons/travel-map.png',
  },
  gaming: {
    workspacePhoto: 'animal-orchestra/photos/family-game-board.png',
    banner: 'home-sections/space-ringed-planet.png',
    serverIcon: 'animal-orchestra/server-icons/game-night.png',
    appIcon: 'animal-orchestra/app-icons/game-dice.png',
  },
  family: {
    workspacePhoto: 'animal-orchestra/photos/community-shop.png',
    banner: 'home-sections/space-planet-left-2.png',
    serverIcon: 'animal-orchestra/server-icons/family-board.png',
    appIcon: 'animal-orchestra/app-icons/message-board.png',
  },
  art: {
    workspacePhoto: 'animal-orchestra/photos/art-workshop.png',
    banner: 'home-sections/space-planet-close.png',
    serverIcon: 'animal-orchestra/server-icons/art-studio.png',
    appIcon: 'animal-orchestra/app-icons/paint-palette.png',
  },
  music: {
    workspacePhoto: 'animal-orchestra/photos/orchestra-rehearsal.png',
    banner: 'home-sections/space-ringed-planet.png',
    serverIcon: 'animal-orchestra/server-icons/music-rehearsal.png',
    appIcon: 'animal-orchestra/app-icons/music-keys.png',
  },
}

const PEOPLE_AVATAR_ASSETS = [
  'animal-orchestra/avatars/rabbit-head.png',
  'animal-orchestra/avatars/bear-head.png',
  'animal-orchestra/avatars/black-cat-head.png',
  'animal-orchestra/avatars/duck-head.png',
  'animal-orchestra/avatars/fox-head.png',
  'animal-orchestra/avatars/owl-head.png',
  'animal-orchestra/avatars/otter-head.png',
  'animal-orchestra/avatars/deer-head.png',
  'animal-orchestra/avatars/frog-head.png',
  'animal-orchestra/avatars/red-panda-head.png',
  'animal-orchestra/avatars/penguin-head.png',
  'animal-orchestra/avatars/hedgehog-head.png',
]

const AGENT_AVATAR_ASSETS = [
  'animal-orchestra/avatars/owl-head.png',
  'animal-orchestra/avatars/red-panda-head.png',
  'animal-orchestra/avatars/black-cat-head.png',
  'animal-orchestra/avatars/otter-head.png',
  'animal-orchestra/avatars/deer-head.png',
  'animal-orchestra/avatars/frog-head.png',
  'animal-orchestra/avatars/penguin-head.png',
  'animal-orchestra/avatars/fox-head.png',
]

function websiteAsset(relativePath) {
  return `website/docs/public/${relativePath}`
}

function assetRelativeFromList(seed, values, index) {
  const offset = fnv1a(`${seed}:asset`) % values.length
  return values[(offset + index) % values.length]
}

function scenarioBySeed(seed) {
  const rng = createRng(seed)
  return pick(rng, DOCS_SCREENSHOT_SCENARIOS)
}

export function createDocsScreenshotFixtures(seed = DEFAULT_SEED) {
  const normalizedSeed = String(seed || DEFAULT_SEED)
  return DOCS_SCREENSHOT_SCENARIOS.map((scenario) =>
    createDocsScreenshotFixture(`${normalizedSeed}:${scenario.key}`, scenario),
  )
}

export function createDocsScreenshotFixture(seed = DEFAULT_SEED, scenarioInput) {
  const normalizedSeed = String(seed || DEFAULT_SEED)
  const scenario = scenarioInput ?? scenarioBySeed(normalizedSeed)
  const rng = createRng(normalizedSeed)
  const hash = shortHash(normalizedSeed)
  const scenarioAssets = WEBSITE_SCENARIO_ASSETS[scenario.key] ?? WEBSITE_SCENARIO_ASSETS.music
  const people = shuffle(rng, PEOPLE)
    .slice(0, 4)
    .map(([name, role], index) => {
      const avatarAsset = assetRelativeFromList(normalizedSeed, PEOPLE_AVATAR_ASSETS, index)
      return {
        name,
        role,
        email: `docs.${scenario.key}.${slugify(name)}.${hash}@shadowob.local`,
        password: 'ShadowDocs123!',
        avatarUrl: null,
        avatarAsset: websiteAsset(avatarAsset),
        avatarAssetPublicPath: avatarAsset,
        primary: index === 0,
      }
    })
  const agentProfiles = shuffle(rng, AGENT_PROFILES)
    .slice(0, 3)
    .map(([name, username, description], index) => {
      const avatarAsset = assetRelativeFromList(normalizedSeed, AGENT_AVATAR_ASSETS, index)
      return {
        name,
        username: `${username}-${scenario.key}-${hash.slice(0, 4)}`,
        description,
        kernelType: 'external',
        avatarUrl: null,
        avatarAsset: websiteAsset(avatarAsset),
        avatarAssetPublicPath: avatarAsset,
      }
    })

  const stableTimestamp = new Date(
    Date.UTC(2026, 0, 12 + (fnv1a(normalizedSeed) % 12), 9, 30, 0),
  ).toISOString()

  const channels = [
    {
      key: 'general',
      name: 'general',
      type: 'text',
      topic: `Daily discussion for ${scenario.name}.`,
    },
    {
      key: 'briefing',
      name: scenario.channelNames[0],
      type: 'announcement',
      topic: `${scenario.label} decisions, updates, and pinned handoffs.`,
    },
    {
      key: 'handoff',
      name: scenario.channelNames[1],
      type: 'text',
      topic: `${scenario.label} tasks, files, cloud computer notes, and Bot coordination.`,
    },
  ]

  const files = scenario.files.map((file) => ({
    name: file.name,
    mime: 'text/markdown',
    content: file.body({ scenario, people }),
  }))

  const server = {
    name: scenario.name,
    slug: `docs-${scenario.slug}-${hash.slice(0, 6)}`,
    description: scenario.tagline,
    iconUrl: null,
    iconAsset: websiteAsset(scenarioAssets.serverIcon),
    bannerUrl: null,
    bannerAsset: websiteAsset(scenarioAssets.banner),
    isPublic: true,
  }
  const spaceAppKey = `${scenario.key}-handoff-${hash.slice(0, 4)}`
  const spaceAppName = `${scenario.label} Space App`
  const spaceAppDescription = `A Space App for ${scenario.domain} handoffs.`
  const spaceAppIconUrl = `https://example.com/shadow-docs/${scenario.key}/icon.png`
  const spaceAppIconAsset = websiteAsset(scenarioAssets.appIcon)
  const spaceAppBaseUrl = `https://example.com/shadow-docs/${scenario.key}`
  const spaceApps = [
    {
      appKey: spaceAppKey,
      name: spaceAppName,
      description: spaceAppDescription,
      iconUrl: spaceAppIconUrl,
      iconAsset: spaceAppIconAsset,
      manifest: {
        schemaVersion: 'shadow.space-app/1',
        appKey: spaceAppKey,
        name: spaceAppName,
        description: spaceAppDescription,
        version: '1.0.0',
        updatedAt: stableTimestamp,
        iconUrl: spaceAppIconUrl,
        iframe: {
          entry: `${spaceAppBaseUrl}/app`,
          allowedOrigins: ['https://example.com'],
        },
        api: {
          baseUrl: `${spaceAppBaseUrl}/api`,
          auth: { type: 'oauth2-bearer' },
        },
        access: {
          defaultPermissions: [`${scenario.key}.handoff:read`],
          defaultApprovalMode: 'none',
        },
        commands: [
          {
            name: 'handoff.prepare',
            title: 'Prepare handoff',
            description: `Prepare a ${scenario.domain} handoff from the workspace context.`,
            ingress: { path: '/commands/handoff.prepare' },
            permission: `${scenario.key}.handoff:read`,
            action: 'read',
            dataClass: 'server-private',
            approvalMode: 'none',
          },
        ],
        skills: [
          {
            name: `${scenario.label} handoff`,
            description: `Summarize ${scenario.domain} workspace context for the team.`,
            commandHints: ['handoff.prepare'],
          },
        ],
      },
    },
  ]

  return {
    seed: normalizedSeed,
    hash,
    stableTimestamp,
    scenario: {
      key: scenario.key,
      label: scenario.label,
      name: scenario.name,
      slug: scenario.slug,
      tagline: scenario.tagline,
      domain: scenario.domain,
      accent: scenario.accent,
    },
    owner: people[0],
    teammates: people.slice(1),
    people,
    server,
    channels,
    agents: agentProfiles,
    spaceApps,
    files,
    media: {
      workspacePhotoName: `docs-${scenario.key}-reference-${hash}.png`,
      workspacePhotoAsset: websiteAsset(scenarioAssets.workspacePhoto),
      workspacePhotoUrl: '',
      publicAssets: {
        workspacePhoto: scenarioAssets.workspacePhoto,
        serverIcon: scenarioAssets.serverIcon,
        serverBanner: scenarioAssets.banner,
        spaceAppIcon: scenarioAssets.appIcon,
        peopleAvatars: people.map((person) => person.avatarAssetPublicPath),
        agentAvatars: agentProfiles.map((agent) => agent.avatarAssetPublicPath),
      },
    },
    messages: [
      {
        channelKey: 'briefing',
        author: 'owner',
        content: scenario.messages[0],
      },
      {
        channelKey: 'briefing',
        author: 'teammate:0',
        content: scenario.messages[1],
      },
      {
        channelKey: 'handoff',
        author: 'owner',
        content: `@${agentProfiles[0].name} please use the pinned files and keep the next handoff readable.`,
      },
    ],
    view: scenario.view,
    shop: {
      category: {
        name: `${scenario.label} Kits`,
        slug: `${scenario.key}-kits-${hash.slice(0, 4)}`,
      },
      products: [
        {
          name: `${scenario.label} Desktop Kit`,
          slug: `${scenario.key}-desktop-kit-${hash.slice(0, 4)}`,
          summary: `Templates for a ${scenario.domain} workspace.`,
          description: `Includes pinned files, channel conventions, and Bot handoff patterns for ${scenario.domain}.`,
          basePrice: 6900,
          status: 'active',
          tags: [scenario.key, 'desktop'],
          specNames: ['Edition'],
          skus: [
            {
              specValues: ['Team'],
              price: 6900,
              stock: 32,
              skuCode: `${scenario.key.slice(0, 3).toUpperCase()}-${hash.slice(0, 4).toUpperCase()}`,
            },
          ],
        },
      ],
    },
  }
}
