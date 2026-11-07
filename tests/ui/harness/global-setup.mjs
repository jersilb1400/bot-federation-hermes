import { buildHarness } from '../build-harness.mjs'

export default async function globalSetup() {
  await buildHarness({ quiet: true })
}
