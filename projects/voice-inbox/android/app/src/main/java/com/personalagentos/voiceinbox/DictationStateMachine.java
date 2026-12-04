package com.personalagentos.voiceinbox;

/**
 * Pure dictation state machine — no Android types, JVM-tested.
 * States: idle -> recording -> uploading -> waiting -> inserting -> idle
 * plus failed side-exit from any non-idle state.
 * Illegal transitions are refused.
 */
public final class DictationStateMachine {

  public enum State {
    IDLE,
    RECORDING,
    UPLOADING,
    WAITING,
    INSERTING,
    FAILED
  }

  private State current = State.IDLE;

  private DictationStateMachine() {}

  public static DictationStateMachine create() {
    return new DictationStateMachine();
  }

  public State getState() {
    return current;
  }

  /** Start recording from idle. */
  public boolean startRecording() {
    if (current != State.IDLE) return false;
    current = State.RECORDING;
    return true;
  }

  /** Stop recording, move to uploading. */
  public boolean stopRecording() {
    if (current != State.RECORDING) return false;
    current = State.UPLOADING;
    return true;
  }

  /** Upload complete, move to waiting for transcription. */
  public boolean uploadComplete() {
    if (current != State.UPLOADING) return false;
    current = State.WAITING;
    return true;
  }

  /** Transcription done, move to inserting. */
  public boolean transcriptionDone() {
    if (current != State.WAITING) return false;
    current = State.INSERTING;
    return true;
  }

  /** Insertion complete, return to idle. */
  public boolean insertionComplete() {
    if (current != State.INSERTING) return false;
    current = State.IDLE;
    return true;
  }

  /** Fail from any non-idle state. */
  public boolean fail() {
    if (current == State.IDLE) return false;
    current = State.FAILED;
    return true;
  }

  /** Reset from failed back to idle. */
  public boolean reset() {
    if (current != State.FAILED) return false;
    current = State.IDLE;
    return true;
  }

  /** Whether the machine is in a terminal state (idle or failed). */
  public boolean isTerminal() {
    return current == State.IDLE || current == State.FAILED;
  }

  /** Whether the machine is in an active recording/uploading/waiting/inserting state. */
  public boolean isActive() {
    return current == State.RECORDING
        || current == State.UPLOADING
        || current == State.WAITING
        || current == State.INSERTING;
  }
}