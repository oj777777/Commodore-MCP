; SPDX-License-Identifier: GPL-3.0-or-later
;
; Original portable C64 fixture for the V4A snapshot_fork worker-risk spike.
; No third-party code or PAC-MAN data is used.
;
; Build with:
;   64tass -a -q -o snapshot-fork-risk.prg snapshot-fork-risk.asm
;
; The program initializes a 16-bit frame tick counter at $C000/$C001, drives
; one SID saw voice so snapshot reuse includes hidden SID/audio state, and
; samples both CIA joystick ports into $C010/$C011 once per frame.

        .cpu "6502"
        * = $0801
        .word basic_end
        .word 10
        .byte $9e
        .text "2064"
        .byte 0
basic_end
        .fill 3, 0

        * = $0810
start
        sei
        ldx #$ff
        stx $c000
        stx $c001
        lda #$00
        sta $c002
        sta $c003

        ; Voice 1 sawtooth with gate on (SID registers $d400-$d406).
        lda #$19
        sta $d400
        lda #$11
        sta $d401
        lda #$0f
        sta $d405
        lda #$00
        sta $d406
        lda #$21
        sta $d404

main
        lda $dc00
        sta $c010
        lda $dc01
        sta $c011

wait_fa
        lda $d012
        cmp #$fa
        bne wait_fa

        inc $c000
        bne wait_release
        inc $c001

wait_release
        lda $d012
        cmp #$fa
        beq wait_release
        jmp main
