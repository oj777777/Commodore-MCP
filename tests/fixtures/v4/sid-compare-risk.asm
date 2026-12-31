; SPDX-License-Identifier: GPL-3.0-or-later
; Original tiny fixture for Commodore Studio V4B sid_compare risk tests.
; Voice 1 triangle tone starts immediately at ~$1234 frequency, then advances
; frequency/control/volume after frame syncs so the write trace and WAV are
; small and deterministic on 6581, 8580 and 8580-digiboost. No filter writes and
; no combined waveform bits. No third-party code or assets.

* = $0801
        .word $080c
        .word 10
        .byte $9e
        .text " 2064"
        .byte 0
        .word 0
        .word 0

main
        sei
        lda #$34
        sta $d400
        lda #$12
        sta $d401
        lda #$00
        sta $d402
        lda #$08
        sta $d403
        lda #$11
        sta $d404
        lda #$00
        sta $d405
        lda #$f0
        sta $d406
        lda #$00
        sta $d415
        sta $d416
        sta $d417
        lda #$0f
        sta $d418

wait1_0
        lda $d012
        cmp #0
        bne wait1_0
wait1_251
        lda $d012
        cmp #251
        bne wait1_251
        lda #$34
        sta $d400
        lda #$13
        sta $d401
        lda #$21
        sta $d404

wait2_0
        lda $d012
        cmp #0
        bne wait2_0
wait2_251
        lda $d012
        cmp #251
        bne wait2_251
        lda #$0a
        sta $d418

done
        jmp done
