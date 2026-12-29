import type { Sql } from 'postgres'

/** App scheduling accounts for the capacity used by all workloads on one daemon. */
export async function createApplicationSchema(client: Sql, name: string) {
  await client`create schema ${client(name)}`
  for (const table of [
    'cloud_computers',
    'sandbox_snapshots',
    'cloud_hostings',
    'cloud_harness_leases',
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_drive_plans',
    'cloud_compute_allocations',
  ]) {
    await client`create table ${client(name)}.${client(table)} (like public.${client(table)} including all)`
  }
}
