import { digest, OAuthClients } from '../../src/modules/integrations/services/platform-federation'

// Only the provider network is simulated. Electron and the separate browser
// use the normal cookies, PKCE exchange, database sessions and account links.
export function desktopProviders(origin: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Loopback fixture only')
  const google = { clientId: 'test-google', clientSecret: 'fixture' }
  const github = { clientId: 'test-github', clientSecret: 'fixture' }
  return new OAuthClients(origin, { google, github }, async (url, init) => {
    const address = String(url)
    if (
      address === 'https://oauth2.googleapis.com/token' ||
      address === 'https://github.com/login/oauth/access_token'
    ) {
      const provider = address.includes('github.com') ? 'github' : 'google'
      const body = init?.body
      if (
        !(body instanceof URLSearchParams) ||
        !body.get('code_verifier') ||
        body.get('code') !== digest(body.get('code_verifier')!) ||
        body.get('client_id') !== 'test-' + provider ||
        body.get('redirect_uri') !== origin + '/api/auth/callback/' + provider
      )
        throw Error('Unexpected provider exchange')
      return Response.json({ access_token: 'fixture-' + provider })
    }
    const auth = new Headers(init?.headers).get('Authorization')
    if (
      auth === 'Bearer fixture-google' &&
      address === 'https://openidconnect.googleapis.com/v1/userinfo'
    )
      return Response.json({
        sub: 'studio-user',
        email: 'studio@example.test',
        name: 'Studio',
        email_verified: true,
      })
    if (auth === 'Bearer fixture-github') {
      if (address === 'https://api.github.com/user')
        return Response.json({ id: 82451, login: 'studio' })
      if (address === 'https://api.github.com/user/emails')
        return Response.json([{ email: 'different@example.test', verified: true, primary: true }])
    }
    throw Error('Unexpected provider request')
  })
}
