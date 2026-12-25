/** How long a call has been quiet, as the browser counts it. */
import { beforeEach, describe, expect, it } from 'vitest';
import { QuietClock } from '../src/quiet';

let now: number;
let quiet: QuietClock;
const pass = (seconds: number): void => {
  now += seconds * 1000;
};
beforeEach(() => {
  now = 5000;
  quiet = new QuietClock(() => now);
  quiet.setAway(false);
});

describe('the quiet clock', () => {
  it('counts silence and starts anew when the user says something', () => {
    pass(30);
    expect(quiet.seconds()).toBe(30);
    quiet.userActive();
    pass(5);
    expect(quiet.seconds()).toBe(5);
  });

  it('counts a greeting nobody answers from its end', () => {
    pass(1);
    quiet.avatarSpeaking(true);
    pass(20);
    expect(quiet.seconds()).toBe(0);
    quiet.avatarSpeaking(false);
    pass(40);
    expect(quiet.seconds()).toBe(40);
  });

  it('counts from the end of an answer, however long it is', () => {
    quiet.userActive();
    pass(8);
    quiet.avatarSpeaking(true);
    for (let part = 0; part < 20; part++) {
      pass(60);
      quiet.avatarWords();
      expect(quiet.seconds()).toBe(0);
    }
    quiet.avatarSpeaking(false);
    expect(quiet.seconds()).toBe(0);
    // It goes on after a short pause, for example around a tool call.
    pass(6);
    quiet.avatarSpeaking(true);
    pass(9);
    quiet.avatarSpeaking(false);
    expect(quiet.seconds()).toBe(0);
  });

  it('stops for noise, but does not take it for conversation', () => {
    pass(100);
    quiet.userSpeaking(true);
    pass(10);
    expect(quiet.seconds()).toBe(100);
    quiet.userSpeaking(false);
    pass(1);
    expect(quiet.seconds()).toBe(101);
  });

  it('does not wait for ever for noise that never ends', () => {
    quiet.userSpeaking(true);
    pass(300);
    expect(quiet.seconds()).toBe(0);
    pass(50);
    expect(quiet.seconds()).toBe(50);
  });

  it('is not started anew by words the application has the avatar say', () => {
    quiet.userActive();
    quiet.avatarSpeaking(true);
    quiet.avatarSpeaking(false);
    pass(60);
    quiet.avatarSpeaking(true, true);
    pass(3);
    quiet.avatarSpeaking(false, true);
    expect(quiet.seconds()).toBe(60);
  });

  it('runs out even when the avatar keeps asking an empty room', () => {
    quiet.avatarSpeaking(true);
    quiet.avatarSpeaking(false);
    for (let round = 0; round < 100; round++) {
      pass(15);
      quiet.avatarSpeaking(true); // the provider prompts a silent user by itself
      pass(5);
      quiet.avatarSpeaking(false);
    }
    // 1,500 seconds of silence, and what is left of 500 seconds of talking after 300.
    expect(quiet.seconds()).toBe(1700);
  });

  it('stands still while push to talk is held, and starts anew at the release', () => {
    pass(50);
    quiet.setHeld(true);
    pass(1000);
    expect(quiet.seconds()).toBe(0);
    expect(quiet.isSilent()).toBe(false);
    quiet.setHeld(false);
    pass(2);
    expect(quiet.seconds()).toBe(2);
    expect(quiet.isSilent()).toBe(true);
  });

  it('stands still while no provider is live', () => {
    pass(20);
    quiet.setAway(true);
    pass(30);
    quiet.setAway(false);
    pass(1);
    expect(quiet.seconds()).toBe(21);
  });

  it('never runs backwards when the clock of the computer is changed', () => {
    pass(20);
    expect(quiet.seconds()).toBe(20);
    pass(-3600);
    expect(quiet.seconds()).toBe(20);
    pass(5);
    expect(quiet.seconds()).toBe(25);
  });
});
