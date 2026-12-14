/** The website's stand-in for @privy-io/expo: nobody signs in on the website. */
import React from 'react'

const refuse = async () => {
  throw new Error('The website has no sign-in.')
}
export const PrivyProvider = ({ children }: { children: React.ReactNode; appId?: string; clientId?: string }) => (
  <>{children}</>
)
export const usePrivy = () => ({ logout: async () => {} })
export const useLoginWithSiws = () => ({ generateMessage: refuse, login: refuse })
