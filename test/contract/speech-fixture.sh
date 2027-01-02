#!/bin/sh
# The contract server pins the digest of this exact file.
[ "$1" = -m ] && [ "$3" = -l ] && [ "$4" = auto ] && [ "$5" = -nt ] && [ "$6" = -f ] || exit 1
if [ "$(wc -c < "$7")" -gt 46 ]; then
  echo warm >> warm-ups
  [ "$SLOW_WARMUP" = 1 ] && exec /bin/sleep 15
  exit 1
fi
case "$(od -An -tu1 -j44 -N1 "$7" | tr -d ' ')" in
  1) exec /bin/sleep 15 ;;
  2) exit 1 ;;
  3) echo '[BLANK_AUDIO]' ;;
  *) echo '  Paper boats. [MUSIC] ' ;;
esac
