// What `npm run lint:deps` checks (dependency-cruiser), on the compiled dist/: the imports the services run, the same
// graph src/tools/fingerprints.ts hashes for each service. (Type-only imports are gone from dist/: they change no hash.)

/**
 * The entry points of the class, club and gateway services, relative to dist/: LAYOUT.services in
 * src/tools/fingerprints.ts (tests/tools/fingerprints.test.ts checks that they agree).
 */
const NON_REGISTRATION_ENTRIES = ['class/main.js', 'club/main.js', 'gateway/main.js', 'tools/healthcheck.js', 'tools/class-busy.js']

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'gateway-reads-sources-over-http',
      severity: 'error',
      from: { path: '^dist/gateway/main\\.js$' },
      to: { path: '^dist/(class|club|square|registration)/', reachable: true },
    },
    {
      name: 'class-and-club-skip-registration-definitions',
      severity: 'error',
      comment:
        'The class, club and gateway services must not reach the definitions only the registration service uses (the website, ' +
        'the parents, sign-up and the /v1/me routes): everything in src/protocol/registration/. If they did, a change ' +
        'to those would change their fingerprints, and could not be deployed with `deploy.sh <tag> --only ' +
        'registration`: it would need every service deployed, and waiting until no class is on. Put a definition ' +
        'only the registration service uses in src/protocol/registration/, one the class or the club service uses too ' +
        'in src/protocol/ (http.ts for the HTTP API), and import from there.',
      from: { path: `^dist/(?:${NON_REGISTRATION_ENTRIES.map(escape).join('|')})$` },
      to: { path: '^dist/protocol/registration/', reachable: true },
    },
  ],
  options: {
    includeOnly: '^dist/',
    moduleSystems: ['es6'],
  },
}
