#!/usr/bin/env bash
# ==============================================================================
# Turn the Pi's Wi-Fi into an offline hotspot so phones and laptops can open the
# dashboard with no router and no internet. Raspberry Pi OS Bookworm or later
# (NetworkManager). Run once, on the Pi, ideally from a keyboard or over Ethernet:
# if you are connected over Wi-Fi, this ends your SSH session.
#
#   sudo BV_HOTSPOT_PASSWORD='at-least-8-chars' ./setup_hotspot.sh [SSID]
#
#   SSID                   default BattVision
#   BV_HOTSPOT_PASSWORD    WPA2 password, 8-63 characters (asked for if unset)
#   BV_HOSTNAME            default battvision -> http://battvision.local:8000
#   BV_WIFI_COUNTRY        two-letter country code, e.g. IN (required once by the
#                          Wi-Fi regulatory rules if it was never set)
#
# Afterwards: join the SSID, open http://10.42.0.1:8000 (or http://battvision.local:8000).
# Undo: sudo nmcli connection delete battvision-hotspot
# ==============================================================================
set -euo pipefail

SSID="${1:-BattVision}"
CON="battvision-hotspot"
HOTSPOT_IP="10.42.0.1"
NEW_HOSTNAME="${BV_HOSTNAME:-battvision}"
IFACE="wlan0"

fail() { echo "ERROR: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run with sudo"
command -v nmcli >/dev/null 2>&1 || fail "nmcli not found: this needs NetworkManager (Raspberry Pi OS Bookworm or later)"
systemctl is-active --quiet NetworkManager || fail "NetworkManager is not running"
nmcli -t -f DEVICE device | grep -x "$IFACE" >/dev/null || fail "no $IFACE device"

PASSWORD="${BV_HOTSPOT_PASSWORD:-}"
if [ -z "$PASSWORD" ]; then
  read -r -s -p "Hotspot password for '$SSID' (8-63 characters): " PASSWORD
  echo
fi
[ "${#PASSWORD}" -ge 8 ] && [ "${#PASSWORD}" -le 63 ] || fail "the password must be 8-63 characters"

if [ -n "${BV_WIFI_COUNTRY:-}" ]; then
  command -v raspi-config >/dev/null 2>&1 || fail "BV_WIFI_COUNTRY needs raspi-config"
  raspi-config nonint do_wifi_country "$BV_WIFI_COUNTRY"
fi
if command -v rfkill >/dev/null 2>&1; then rfkill unblock wifi; fi

# Hostname for http://<name>.local (avahi-daemon publishes it on every interface).
if [ "$(hostname)" != "$NEW_HOSTNAME" ]; then
  hostnamectl set-hostname "$NEW_HOSTNAME"
  if grep -q '^127\.0\.1\.1' /etc/hosts; then
    sed -i "s/^127\.0\.1\.1.*/127.0.1.1\t$NEW_HOSTNAME/" /etc/hosts
  else
    printf '127.0.1.1\t%s\n' "$NEW_HOSTNAME" >> /etc/hosts
  fi
  echo "hostname set to $NEW_HOSTNAME"
fi

if nmcli -t -f NAME connection show | grep -x "$CON" >/dev/null; then
  nmcli connection delete "$CON"
fi
# WPA2-AES only (some phones refuse WPA/TKIP); 2.4 GHz reaches further through a lab;
# ipv4.method shared = NetworkManager runs DHCP + DNS for the clients on 10.42.0.0/24.
nmcli connection add type wifi ifname "$IFACE" con-name "$CON" ssid "$SSID" \
  802-11-wireless.mode ap 802-11-wireless.band bg \
  ipv4.method shared ipv4.addresses "$HOTSPOT_IP/24" ipv6.method disabled \
  wifi-sec.key-mgmt wpa-psk wifi-sec.proto rsn wifi-sec.pairwise ccmp wifi-sec.group ccmp \
  wifi-sec.psk "$PASSWORD" \
  connection.autoconnect yes connection.autoconnect-priority 100
nmcli connection up "$CON"

nmcli -t -f GENERAL.STATE connection show "$CON" | grep activated >/dev/null || fail "the hotspot did not come up (journalctl -u NetworkManager)"
if systemctl is-active --quiet avahi-daemon; then
  MDNS="http://$NEW_HOSTNAME.local:8000"
else
  MDNS="(avahi-daemon not running: use the IP)"
fi

echo
echo "Hotspot '$SSID' is up and starts at boot."
echo "  Dashboard:  http://$HOTSPOT_IP:8000"
echo "  By name:    $MDNS"
echo "  Phones may say 'no internet': choose to stay connected, and turn mobile data off"
echo "  if the page does not load (Android may otherwise send requests over mobile data)."
