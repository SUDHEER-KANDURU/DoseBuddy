package com.example.dosebuddy.controller;

import com.example.dosebuddy.dto.SymptomEntryRequest;
import com.example.dosebuddy.security.UserPrincipal;
import com.example.dosebuddy.service.SymptomEntryService;
import com.example.dosebuddy.repository.MedicationRepository;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.*;
import java.time.OffsetDateTime;
import java.util.Map;

@RestController
@RequestMapping("/api/symptoms")
@CrossOrigin(origins = "*")
public class SymptomEntryController {
    private final SymptomEntryService service;
    private final MedicationRepository medications;
    public SymptomEntryController(SymptomEntryService service, MedicationRepository medications){this.service=service;this.medications=medications;}
    @GetMapping("/medications") public ResponseEntity<?> medications(@AuthenticationPrincipal UserPrincipal principal){return ResponseEntity.ok(medications.findByUser_IdOrderByNameAsc(principal.getUserId()).stream().map(m->Map.of("id",m.getId(),"name",m.getName()==null?"Medication":m.getName())).toList());}
    @PostMapping public ResponseEntity<?> create(@RequestBody SymptomEntryRequest request,@AuthenticationPrincipal UserPrincipal principal){try{return ResponseEntity.status(HttpStatus.CREATED).body(service.create(principal.getUserId(),request));}catch(IllegalArgumentException e){return ResponseEntity.badRequest().body(Map.of("message",e.getMessage()));}}
    @GetMapping public ResponseEntity<?> list(@RequestParam(required=false) OffsetDateTime from,@RequestParam(required=false) OffsetDateTime to,@AuthenticationPrincipal UserPrincipal principal){try{return ResponseEntity.ok(service.list(principal.getUserId(),from,to));}catch(IllegalArgumentException e){return ResponseEntity.badRequest().body(Map.of("message",e.getMessage()));}}
    @PatchMapping("/{id}") public ResponseEntity<?> update(@PathVariable Long id,@RequestBody SymptomEntryRequest request,@AuthenticationPrincipal UserPrincipal principal){try{return service.update(id,principal.getUserId(),request).<ResponseEntity<?>>map(ResponseEntity::ok).orElseGet(()->ResponseEntity.notFound().build());}catch(IllegalArgumentException e){return ResponseEntity.badRequest().body(Map.of("message",e.getMessage()));}}
    @DeleteMapping("/{id}") public ResponseEntity<?> delete(@PathVariable Long id,@AuthenticationPrincipal UserPrincipal principal){return service.delete(id,principal.getUserId())?ResponseEntity.noContent().build():ResponseEntity.notFound().build();}
}
