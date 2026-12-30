# The helper of start_again.rs: $1 the daemon's pid, $2 its launchd job, $3 the state file. Its stdin is a pipe only the
# daemon holds open, so `read` sleeps until the daemon writes a word or is gone, however it ended.
start=$(date +%s)
last=0 n=0
read -r _ last n 2>/dev/null < "$3"
case "$last$n" in *[!0-9]* | "") last=0 n=0 ;; esac
[ $((start - last)) -lt 300 ] && n=$((n + 1)) || n=0
[ "$n" -gt 5 ] && n=5
echo "$$ $start $n" 2>/dev/null > "$3"

word=
read -r word
[ "$word" = stop ] && exit 0
# A restart the board asked for: wait for the daemon to end.
[ "$word" = restart ] && cat > /dev/null
i=0
while kill -0 "$1" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.2; i=$((i + 1)); done

# Up for under 5 minutes: 10, 20, 40, 80, 160, then 240 s first, unless another daemon started meanwhile.
if [ "$word" != restart ] && [ $(($(date +%s) - start)) -lt 300 ]; then
  wait=$((10 << n))
  [ $wait -gt 240 ] && wait=240
  while [ $wait -gt 0 ]; do
    sleep 5
    wait=$((wait - 5))
    pid=$$
    read -r pid _ 2>/dev/null < "$3"
    [ "${pid:-$$}" = $$ ] || exit 0
  done
fi
exec launchctl kickstart "$2"
