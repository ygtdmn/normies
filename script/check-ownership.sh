#!/usr/bin/env bash
# Checks the "Ownership" section of README.md against the chain: every contract in the "Deployed Contracts" table is
# owned by the Admin Safe, and the deployer's Lifebuoy rescue access is locked. Read-only.
#
# Usage: script/check-ownership.sh      (RPC from MAINNET_RPC, else Alchemy with API_KEY_ALCHEMY from .env)
#
# Roles on the Pixel Market stack are checked by script/HandoffOwnership.s.sol with MODE=check.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SAFE=0xAF8e9BDcF6463EA1f50f8f70ECF13d85a092a1Aa
# These have no Lifebuoy, so there is no rescue access to lock.
NO_LIFEBUOY=" NormiesRevenuePool NormiesRoyaltySplitter NormiesArenaMigrator "

if [ -n "${MAINNET_RPC:-}" ]; then
  RPC=$MAINNET_RPC
else
  key=$( (set +u; . "$ROOT/.env" > /dev/null 2>&1; echo "${API_KEY_ALCHEMY:-}") )
  [ -n "$key" ] || { echo "set MAINNET_RPC or API_KEY_ALCHEMY in smart-contracts/.env" >&2; exit 1; }
  RPC="https://eth-mainnet.g.alchemy.com/v2/$key"
fi

read_one() { cast call "$1" "$2" --rpc-url "$RPC" | awk '{print $1}'; }

table=$(sed -nE 's/^\| *([A-Za-z0-9]+) *\| *`(0x[0-9a-fA-F]{40})` *\|$/\1 \2/p' "$ROOT/README.md")
[ -n "$table" ] || { echo "no contract table found in README.md" >&2; exit 1; }

bad=0 n=0
while read -r name address; do
  n=$((n + 1))
  if ! owner=$(read_one "$address" "owner()(address)"); then
    echo "FAIL $name $address: could not read the owner"; bad=1; continue
  fi
  if [ "${owner,,}" != "${SAFE,,}" ]; then
    echo "FAIL $name $address: owned by $owner, not the Admin Safe"; bad=1
  fi
  [[ "$NO_LIFEBUOY" != *" $name "* ]] || { echo "     $name: owner $owner, no rescue access"; continue; }
  if ! lock=$(read_one "$address" "rescueLocked()(uint256)"); then
    echo "FAIL $name $address: could not read the rescue lock"; bad=1; continue
  fi
  # Bit 1 is the deployer's access; other bits lock other things.
  if [ $((lock & 1)) != 1 ]; then
    echo "FAIL $name $address: the deployer's rescue access is not locked"; bad=1
  fi
  echo "     $name: owner $owner, rescue lock $lock"
done <<< "$table"

[ $bad = 0 ] || { echo "ownership check failed" >&2; exit 1; }
echo "all $n contracts are owned by the Admin Safe with the deployer's rescue access locked"
