# Sourced by deploy.sh and test-env-tag.sh: remembers the deployed image tags in the .env.
#
# update_env <env-file> [NAME=value | -NAME]...
# Sets each NAME=value (in its line, or in a new line at the end) and takes out every line of each -NAME, all in one
# rewrite. A value may hold letters, digits, `_`, `.` and `-` only (an image tag), so it is safe in the file and in sed.
# Every step is explicit (`||`), because `set -e` does not apply inside a function that is called as the left side of
# `||`. The new text is made in <env-file>.new first; the .env is touched only after that worked and is checked, and
# then it is overwritten in place, so it keeps its inode, owner and mode. A failure returns 1 with the .env as it was
# (a failed overwrite is put back from a private copy) and no leftover files.
update_env() {
  local file="$1" new="$1.new" old="$1.old" op name value script="" append="" sets=() drops=()
  shift
  for op in "$@"; do
    case "$op" in
      -*) name="${op#-}" value="" ;;
      *=*) name="${op%%=*}" value="${op#*=}" ;;
      *) return 1 ;;
    esac
    [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || return 1
    if [ "${op#-}" != "$op" ]; then
      drops+=("$name")
      script+="/^${name}=/d;"
    else
      [[ "$value" =~ ^[A-Za-z0-9_.-]+$ ]] || return 1
      sets+=("${name}=${value}")
      if grep -q "^${name}=" "$file"; then
        script+="s|^${name}=.*|${name}=${value}|;"
      else
        append+="${name}=${value}"$'\n'
      fi
    fi
  done
  # A last line without its newline would run into an appended one.
  [ -z "$append" ] || [ ! -s "$file" ] || [ -z "$(tail -c 1 "$file")" ] || append=$'\n'"$append"
  (umask 077 && sed "$script" "$file" > "$new" && printf '%s' "$append" >> "$new") || { rm -f "$new"; return 1; }
  [ -s "$new" ] || { rm -f "$new"; return 1; }
  for op in ${sets[@]+"${sets[@]}"}; do grep -qx "$op" "$new" || { rm -f "$new"; return 1; }; done
  for name in ${drops[@]+"${drops[@]}"}; do ! grep -q "^${name}=" "$new" || { rm -f "$new"; return 1; }; done
  (umask 077 && cp "$file" "$old") || { rm -f "$new" "$old"; return 1; }
  if cat "$new" > "$file"; then
    rm -f "$new" "$old"
    return 0
  fi
  cat "$old" > "$file" || echo "deploy: could not restore $file, a copy is in $old" >&2
  rm -f "$new"
  return 1
}

# write_image_tag <env-file> <tag>: sets IMAGE_TAG.
write_image_tag() {
  update_env "$1" "IMAGE_TAG=$2"
}

# read_env <env-file> <NAME>: prints the value of NAME's last line, or nothing. Read by the shell itself, so that it
# cannot fail.
read_env() {
  local line value=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$2"=*) value="${line#"$2"=}" ;; esac
  done < "$1"
  printf '%s' "$value"
}
