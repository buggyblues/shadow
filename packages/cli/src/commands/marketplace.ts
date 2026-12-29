import { Command, InvalidArgumentError, Option } from 'commander'
import { getClient } from '../utils/client.js'
import { output, outputError } from '../utils/output.js'

type Client = Awaited<ReturnType<typeof getClient>>
type Options = { profile?: string; json?: boolean }
type Page = { limit: number; offset: number }
type Rates = { baseDailyRate: number; messageFee: number }
type Product = {
  title: string
  botId: string
  listingStatus?: string
  description?: string
  tags?: string[]
  depositAmount?: number
}
const integer = (min: number, max: number) => (raw: string) => {
  const number = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number) || number < min || number > max)
    throw new InvalidArgumentError(`Expected a whole number from ${min} to ${max}`)
  return number
}
const price = integer(0, 100000)
const tags = (raw: string) => raw.split(',').map((value) => value.trim())
const command = (group: Command, action: string, description: string) =>
  group
    .command(action)
    .description(description)
    .option('--profile <name>', 'Profile to use')
    .option('--json', 'Output as JSON')
const paged = (cmd: Command) =>
  cmd
    .option('--limit <n>', 'Page size', integer(1, 100), 20)
    .option('--offset <n>', 'Page offset', integer(0, 99999999), 0)
const product = (cmd: Command, statuses: string[]) =>
  cmd
    .option('--description <text>', 'Listing description')
    .option('--tags <tags>', 'Comma-separated tags', tags)
    .option('--deposit-amount <n>', 'Deposit in coins', integer(0, 1000000))
    .addOption(new Option('--listing-status <state>', 'Publication status').choices(statuses))
async function run(options: Options, invoke: (client: Client) => Promise<unknown>) {
  try {
    const client = await getClient(options.profile)
    output(await invoke(client), { json: options.json })
  } catch (error) {
    outputError(error instanceof Error ? error.message : String(error), { json: options.json })
    process.exitCode = 1
  }
}

export function createMarketplaceCommand(): Command {
  const marketplace = new Command('marketplace').description('Bot rental marketplace')
  const listings = marketplace.command('listings').description('Listing commands')
  paged(command(listings, 'list', 'Browse marketplace listings'))
    .option('--keyword <text>', 'Listing keyword')
    .option('--tags <tags>', 'Comma-separated tags', tags)
    .option('--min-price <n>', 'Minimum daily rate', price)
    .option('--max-price <n>', 'Maximum daily rate', price)
    .action(
      (
        options: Options &
          Page & { keyword?: string; tags?: string[]; minPrice?: number; maxPrice?: number },
      ) => {
        const { keyword, tags, minPrice, maxPrice, limit, offset } = options
        return run(options, (client) =>
          client.browseListings({ keyword, tags, minPrice, maxPrice, limit, offset }),
        )
      },
    )
  paged(
    command(listings, 'mine', 'List all owned listings, including drafts and rented offers'),
  ).action((o: Options & Page) =>
    run(o, (c) => c.listMyListings({ limit: o.limit, offset: o.offset })),
  )
  command(listings, 'get', 'Read a public offer')
    .argument('<listing-id>')
    .action((id: string, o: Options) => run(o, (c) => c.getListing(id)))
  product(command(listings, 'create', 'Create a draft, or explicitly publish an offer'), [
    'draft',
    'active',
  ])
    .requiredOption('--bot-id <id>', 'Shareable Bot ID')
    .requiredOption('--title <title>', 'Listing title')
    .requiredOption('--base-daily-rate <n>', 'Daily rate in coins', price)
    .requiredOption('--message-fee <n>', 'Fee per tenant message', price)
    .action(({ profile, json, ...data }: Options & Product & Rates) =>
      run({ profile, json }, (client) => client.createListing(data)),
    )
  product(command(listings, 'update', 'Update prices, terms or publication status'), [
    'active',
    'paused',
    'draft',
    'closed',
  ])
    .option('--bot-id <id>', 'Shareable Bot ID')
    .option('--title <title>', 'New title')
    .option('--base-daily-rate <n>', 'New daily rate', price)
    .option('--message-fee <n>', 'New fee per tenant message', price)
    .action((id: string, { profile, json, ...data }: Options & Partial<Product & Rates>) =>
      run({ profile, json }, (c) => c.updateListing(id, data)),
    )
    .argument('<listing-id>')
  command(listings, 'delete', 'Remove a listing or archive it if contracts exist')
    .argument('<listing-id>')
    .action((id: string, o: Options) => run(o, (c) => c.deleteListing(id)))

  const contracts = marketplace.command('contracts').description('Rental contracts')
  paged(command(contracts, 'list', 'List contracts'))
    .addOption(new Option('--role <role>').choices(['owner', 'tenant']))
    .option('--status <status>', 'Filter by contract status')
    .action(({ profile, json, ...query }: Options & Page & { role?: string; status?: string }) =>
      run({ profile, json }, (c) => c.listContracts(query)),
    )
  command(contracts, 'get', 'Read signed terms and reports')
    .argument('<contract-id>')
    .action((id: string, o: Options) => run(o, (c) => c.getContract(id)))
  command(contracts, 'create', 'Get a quote or sign the exact reviewed terms')
    .requiredOption('--listing-id <id>', 'Listing ID')
    .requiredOption('--hours <n>', 'Duration in hours', integer(1, 8760))
    .option(
      '--agree-to-terms',
      'Accept the reviewed quote. Without this flag, only fetch the quote.',
    )
    .option('--quote-id <id>', 'Previously reviewed quote')
    .option('--idempotency-key <key>', 'Required to sign. Reuse this key for retries.')
    .action(
      (
        o: Options & {
          listingId: string
          hours: number
          agreeToTerms?: boolean
          quoteId?: string
          idempotencyKey?: string
        },
      ) =>
        run(o, (c) => {
          if (!o.agreeToTerms) return c.getRentalQuote(o.listingId, o.hours)
          if (!o.quoteId || !o.idempotencyKey)
            throw Error('Signing requires --quote-id and --idempotency-key')
          return c.signContract({
            listingId: o.listingId,
            durationHours: o.hours,
            agreedToTerms: true,
            quoteId: o.quoteId,
            idempotencyKey: o.idempotencyKey,
          })
        }),
    )
  command(contracts, 'cancel', 'Terminate a contract')
    .argument('<contract-id>')
    .requiredOption('--idempotency-key <key>', 'Reuse this key for retries')
    .option('--reason <reason>', 'Reason for termination')
    .action((id: string, o: Options & { reason?: string; idempotencyKey: string }) =>
      run(o, (c) =>
        c.terminateContract(id, { reason: o.reason, idempotencyKey: o.idempotencyKey }),
      ),
    )
  return marketplace
}
