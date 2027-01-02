'use strict'
const fs = require('node:fs')
const { check } = require('../local/plan')

const marker = '/run/atlas-egress/ready'
const resolver = '/run/atlas-egress/resolv.conf'
const bridge = id => 'raeg' + id.replaceAll('-', '').slice(0, 11)

function enabled() {
  try {
    return [marker, resolver].every(file => {
      const stat = fs.lstatSync(file)
      return stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022)
    }) && fs.readFileSync(marker, 'utf8').trim() === 'v1'
  } catch {
    return false
  }
}

function networkArgs(id) {
  check(enabled(), 'Outbound network guard is unavailable on this node')
  return ['--ipv6=false', '--opt', 'com.docker.network.bridge.name=' + bridge(id)]
}

module.exports = { enabled, resolver, networkArgs }
