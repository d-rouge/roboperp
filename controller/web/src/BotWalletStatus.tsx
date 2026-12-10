import type { BotApiWallet } from './bot.types'

interface Props {
  wallet: BotApiWallet
  online: boolean
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

function BotWalletStatus({ wallet, online }: Props) {
  return (
    <div className="wallet-status">
      <span className="wallet-status__address" title={wallet.accountAddress}>
        Main account {shortAddress(wallet.accountAddress)}
      </span>
      {!online ? (
        <span className="wallet-status__warning">Bot offline; agent key status unavailable</span>
      ) : wallet.status === 'missing_key' ? (
        <span className="wallet-status__warning">API-agent key missing or mismatched</span>
      ) : null}
    </div>
  )
}

export default BotWalletStatus
