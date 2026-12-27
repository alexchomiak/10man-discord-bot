'use strict';

const { presenceText } = require('./streambot/presenceMetadata');

function searchDescription(value, max) {
  return presenceText(value)
    .replace(/(?:\/\/|\b(?:mailto|tel|jellyfin):|\b(?:[\w-]+\.)+[a-z]{2,63}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b)\S*/gi, ' ')
    .replace(/#?\byoutube\b/gi, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}

module.exports = { searchDescription };
