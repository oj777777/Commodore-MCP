; SPDX-License-Identifier: GPL-3.0-or-later
; ORBIT SCOOP - original sample game for Commodore Studio / commodore-mcp 3.0.0
; Written for this repository; no third-party code or art is included.
; Concept: move the collector with joystick port 2 to line up under each falling
; star; every aligned catch increments SCORE. Fire starts the round.

* = $0801
        .byte $0c,$08,$0a,$00,$9e,$20,$32,$30,$36,$34,$00,$00,$00,$00,$00

; Fixed game-variable scratch map so scenarios can assert stable addresses.
score = $c000
game_state = $c001
player_col = $c002
star_index = $c003
star_col = $c004
star_row = $c005
star_tick = $c006
star_ptr = $c007

* = $0810
main:
        sei
        lda #0
        sta score
        sta game_state
        sta star_index
        sta star_tick
        lda #19
        sta player_col
        lda #$00
        sta $d020
        sta $d021
        lda #$06
        sta $d021
        lda #$0e
        sta $d020
        jsr clear_screen
        jsr draw_title
        lda #0
        sta game_state

title_loop:
        jsr wait_raster
frame_tick:
        lda game_state
        bne playing_loop_entry
        lda $dc00
        and #$10
        beq start_round
        jmp title_loop

start_round:
        jsr start_game
        jmp title_loop

playing_loop_entry:
        jsr handle_player
        jsr tick_star
        jmp title_loop

; Wait for a fixed raster line once per frame (leave it, then arrive again).
wait_raster:
wait_leave:
        lda $d012
        cmp #$80
        beq wait_leave
wait_arrive:
        lda $d012
        cmp #$80
        bne wait_arrive
        rts

; Fill screen with spaces and colour RAM with white.
clear_screen:
        lda #$20
        ldx #0
clr_loop:
        sta $0400,x
        sta $0500,x
        sta $0600,x
        sta $06e8,x
        lda #1
        sta $d800,x
        sta $d900,x
        sta $da00,x
        sta $dae8,x
        lda #$20
        inx
        bne clr_loop
        rts

; Draw the title screen strings.
draw_title:
        ldx #0
title_loop_copy:
        lda title_text,x
        beq title_done
        sta $04ae,x
        inx
        jmp title_loop_copy
title_done:
        ldx #0
hint_loop:
        lda hint_text,x
        beq hint_done
        sta $054d,x
        inx
        jmp hint_loop
hint_done:
        ldx #0
fire_loop:
        lda fire_text,x
        beq fire_done
        sta $05c5,x
        inx
        jmp fire_loop
fire_done:
        rts

; Start a new round: clear, draw HUD/player and spawn the first star.
start_game:
        lda #0
        sta $d020
        sta $d021
        jsr clear_screen
        ldx #0
score_loop:
        lda score_text,x
        beq score_done
        sta $0401,x
        inx
        jmp score_loop
score_done:
        lda #$07
        sta $d407
        sta $d408
        lda #0
        sta score
        sta star_index
        sta star_tick
        lda #19
        sta player_col
        ldx #19
        lda #$1e
        sta $0770,x
        jsr draw_score
        jsr spawn_star
        lda #1
        sta game_state
        rts

; Convert score (0..99) to two screen-code digits at $0407/$0408.
draw_score:
        lda score
        ldx #0
div10:
        cmp #10
        bcc div_done
        sec
        sbc #10
        inx
        jmp div10
div_done:
        tay
        txa
        clc
        adc #$30
        sta $0407
        tya
        clc
        adc #$30
        sta $0408
        rts

; Read joystick port 2 and move the collector left/right.
handle_player:
        lda $dc00
        and #$04
        bne check_right
        ldx player_col
        beq check_right
        lda #$20
        sta $0770,x
        dex
        stx player_col
        lda #$1e
        sta $0770,x
check_right:
        lda $dc00
        and #$08
        bne handle_done
        ldx player_col
        cpx #39
        beq handle_done
        lda #$20
        sta $0770,x
        inx
        stx player_col
        lda #$1e
        sta $0770,x
handle_done:
        rts

; Advance the star one row every second frame; resolve at row 21.
tick_star:
        inc star_tick
        lda star_tick
        cmp #2
        bcc tick_done
        lda #0
        sta star_tick

        lda star_row
        cmp #21
        beq resolve_star

        ; erase old star cell
        lda star_ptr
        sta $fb
        lda star_ptr+1
        sta $fc
        ldy #0
        lda #$20
        sta ($fb),y

        ; move down one row (+40 bytes)
        lda star_ptr
        clc
        adc #40
        sta star_ptr
        bcc no_carry
        inc star_ptr+1
no_carry:
        inc star_row
        jmp draw_star

resolve_star:
        ; erase the star at its arrival cell
        lda star_ptr
        sta $fb
        lda star_ptr+1
        sta $fc
        ldy #0
        lda #$20
        sta ($fb),y
        lda star_col
        cmp player_col
        bne resolve_miss
        inc score
        jsr draw_score
resolve_miss:
        inc star_index
        lda star_index
        cmp #8
        bcc resolve_spawn
        lda #0
        sta star_index
resolve_spawn:
        jsr spawn_star
tick_done:
        rts

; Spawn the next star at row 4 using the column table.
spawn_star:
        ldx star_index
        lda star_cols,x
        sta star_col
        lda #4
        sta star_row
        lda #$a0
        clc
        adc star_col
        sta star_ptr
        lda #$04
        sta star_ptr+1
        lda #0
        sta star_tick
draw_star:
        lda star_ptr
        sta $fb
        lda star_ptr+1
        sta $fc
        ldy #0
        lda #$2a
        sta ($fb),y
        rts

; Screen-code title and hint text (A=1..Z=26, space=32).
title_text:
        .byte $0f,$12,$02,$09,$14,$20,$13,$03,$0f,$0f,$10,$00
hint_text:
        .byte $0d,$0f,$16,$05,$20,$14,$0f,$20,$03,$01,$14,$03,$08,$00
fire_text:
        .byte $06,$09,$12,$05,$20,$14,$0f,$20,$13,$14,$01,$12,$14,$00
score_text:
        .byte $13,$03,$0f,$12,$05,$20,$00

; Star spawn column table: first star lands on the starting column 19.
star_cols:
        .byte 19,10,29,15,24,8,32,17
